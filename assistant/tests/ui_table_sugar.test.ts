import { expect, test } from "bun:test";
import { expandUiTableBlocks, hasUiTableFence } from "../src/agent/cards/siu/ui_table_sugar.ts";
import { inlineCardDigest, mayHaveInlineCards, parseReply, repairedCardSource, replyHistoryText, replyPlainText } from "../src/agent/cards/siu/inline-cards.ts";
import { initInlineCardRecords } from "../src/agent/cards/inline_cards_service.ts";
import { mockScenario } from "../src/agent/providers/mock_scenarios.ts";

const table = "Label | Value\n--- | ---:\nA | 1,200\nB | 42";
const block = (kind: string, body = table) => "```ui " + kind + "\ntitle: Weekly\n" + body + "\n```";

test("all shorthand kinds reach the SIU parser and history", () => {
  for (const kind of ["bars", "share", "trend", "timeline", "stat", "facts", "steps", "checks"] as const) {
    const raw = block(kind, table + "\nC | 500");
    expect(hasUiTableFence(raw)).toBe(true);
    expect(mayHaveInlineCards(raw)).toBe(true);
    const parsed = parseReply(raw);
    expect(parsed.issues).toEqual([]);
    const card = parsed.segments[0];
    if (card?.type !== "card") throw Error(kind);
    expect(String(card.card.body.elements[0]?.tag)).toBe(["facts", "steps", "checks"].includes(kind) ? "item" : kind);
    expect(replyHistoryText(raw)).toContain("Weekly");
    expect(replyPlainText(raw)).toContain("A");
    expect(repairedCardSource(raw)).toBe(raw);
  }
});

test("safe attributes, escaped pipes, options, tones and units", () => {
  const xml = expandUiTableBlocks(block("bars", "unit: kg\nsort: desc\n" + table.replace("A", "A\\|B &<>'")));
  expect(xml).toContain('label="A|B &<>\'" value="1200"');
  expect(xml).toContain('<bars unit="kg" sort="desc">');
  expect(xml).toContain('value="42"');
  const checks = expandUiTableBlocks(block("checks", "A|B\n---|---\nx|ok\ny|fail\nz|warn"));
  expect(checks).toContain('icon="check" tone="success"');
  expect(checks).toContain('icon="alert" tone="danger"');
  expect(checks).toContain('tone="warning"');
  expect(initInlineCardRecords("m", block("facts", table.replace("A", '"><button submit>Go</button>')))).toBeUndefined();
});

test("streaming, ordinary outer fences, fallback text and tables", () => {
  const start = "~~~ui bars\nx|y\n---|---\n";
  expect(expandUiTableBlocks(start, { streaming: true })).toContain("x|y");
  for (const rows of ["x|1", "x|1\ny|2"]) {
    const parsed = parseReply(start + rows, { streaming: true });
    expect(parsed.segments[0]).toMatchObject({ type: "card", streaming: true, closed: false });
    expect(expandUiTableBlocks(start + rows, { streaming: true }).match(/<part /g)?.length).toBe(rows.split("\n").length);
  }
  expect(expandUiTableBlocks(start + "x|1\n|y|", { streaming: true })).toBe(expandUiTableBlocks(start + "x|1", { streaming: true }));
  for (const outer of ["````", "~~~"]) {
    const nested = outer + "markdown\n" + block("stat") + "\n" + outer;
    expect(expandUiTableBlocks(nested)).toBe(nested);
    expect(parseReply(nested).segments).toEqual([{ type: "text", text: nested }]);
  }
  for (const [kind, body] of [["unknown", table], ["table", table], ["bars", table + "\nx | oops"],
    ["share", table + "\nx|1,2"], ["trend", "x|y\n---|---\nx|4"], ["stat", "anything"]] as const) {
    const raw = block(kind, body);
    expect(expandUiTableBlocks(raw)).toBe("**Weekly**\n\n" + body);
    expect(replyHistoryText(raw)).toContain(body);
  }
  expect(initInlineCardRecords("m", block("unknown", "<card><button submit>Go</button></card>"))).toBeUndefined();
});

test("normalized source ranges survive expansions, fallback and later interactive cards", () => {
  const native = '<card title="Pick"><button primary submit>Go</button></card>';
  const parts = [block("trend"), block("checks").replaceAll("```", "~~~~"), native];
  const source = ["前🌿", parts[0], block("unknown"), parts[1], parts[2], "尾巴"].join("\n");
  const raw = source.replaceAll("\n", "\r\n");
  const cards = parseReply(raw).segments.filter(s => s.type === "card");
  expect(cards.map(c => source.slice(...c.range))).toEqual(parts);
  expect(cards.map(c => c.digest)).toEqual(parts.map(inlineCardDigest));
  expect(initInlineCardRecords("m", raw)?.[inlineCardDigest(native)]?.source?.cardIndex).toBe(2);
});

test("demo renders five static cards and a lossless custom fallback", () => {
  const raw = mockScenario("/demo ui-tables", [], 0)!.text;
  expect(parseReply(raw).segments.filter(s => s.type === "card")).toHaveLength(5);
  expect(replyPlainText(raw)).toContain("北门 | 地铁口");
});

test("SIU quoted attributes preserve literals or fall back losslessly", () => {
  const raw = block("facts", 'x|y\n---|---\nQ&A|"100%"\nTime|It\'s < 5ms').replace("Weekly", "R&D Budget");
  expect(parseReply(raw).segments[0]?.type).toBe("card");
  const text = replyPlainText(raw);
  for (const literal of ["R&D Budget", "Q&A", '"100%"', "It's < 5ms"]) expect(text).toContain(literal);
  expect(text).not.toMatch(/&(?:amp|lt|quot|apos);/);
  for (const val of ["C:\\", 'She said "it\'s"', "</CARD>"]) {
    const body = "x|y\n---|---\na|" + val;
    expect(expandUiTableBlocks(block("facts", body))).not.toContain("<card");
  }
  expect(expandUiTableBlocks(block("facts", "no table\ntitle: intact"))).toBe("**Weekly**\n\nno table\ntitle: intact");
});

test("charts require identical suffixes and infer units", () => {
  for (const kind of ["bars", "trend", "share"]) {
    const chart = (a: string, b: string, lead = "") => expandUiTableBlocks(block(kind, lead + "x|y\n---|---\na|" + a + "\nb|" + b));
    for (const [a, b] of [["250ms", "1s"], ["50%", "100"], ["1MB", "2%"], ["250ms", "1"]] as const) {
      expect(chart(a, b)).not.toContain("<card");
    }
    expect(chart("1ms", "2 ms")).toContain('unit="ms"');
    expect(chart("1ms", "2ms", "unit: s\n")).not.toContain("<card");
  }
});
