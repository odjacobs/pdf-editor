/// Putting pages in order by the number printed on each: reading a number,
/// what needs an answer, the new order, and the engine's part.
import { describe, expect, it } from "vitest";
import {
  areaAt,
  canOrder,
  collateOrder,
  duplicates,
  formatRuns,
  missingRuns,
  needingAnswer,
  numberFor,
  pageNumberIn,
  readEntry,
  type CollateEntry,
  type PageArea,
  type PageNumber,
} from "../src/engine/collate";
import { createEngine } from "../src/engine/engine";
import { areaPixels } from "../src/engine/ocr";
import { ALL_PERMISSIONS } from "../src/engine/security";
import { makePdf, mupdf, t, validatePdf } from "./helpers";

const read = (text: string) => {
  const n = pageNumberIn(text);
  return n && (n.series === "roman" ? `roman ${n.value}` : n.value);
};

describe("reading a page number", () => {
  it.each([
    "12", "- 12 -", "– 12 –", "Page 12", "p. 12", "p.12", "PAGE 12.", "12 of 340", "Page 12 of 340", "12/340", "12 / 340",
    "12 | Title", "Title 12", "[12]", "12.", "Page 12, part 3", "Chapter 3 12", "Revised 2/14/2024 12",
  ])("reads 12 from %j", (text) => expect(read(text)).toBe(12));

  it.each([
    ["l2", 12], ["I2", 12], ["1|", 11], ["2O", 20], ["1o", 10], ["S1", 51], ["1B", 18], ["10O", 100],
  ])("corrects a misread digit in %j", (text, value) => expect(read(text)).toBe(value));

  it.each(["", "Title", "SOB", "Bill of Sale", "lO", "l", "A4B", "0", "1.2", "1234567", "12/05/2024", "mild civil mix"])("finds no number in %j", (text) =>
    expect(read(text)).toBeNull(),
  );

  it("reads roman numerals as front matter", () => {
    expect(["i", "ii", "iv", "xii", "- ix -", "Preface iv", "xl", "IV", "- XII -"].map(read)).toEqual([1, 2, 4, 12, 9, 4, 40, 4, 12].map((n) => `roman ${n}`));
    expect(read("Part IV of the report")).toBeNull();
    // A number wins over a roman numeral.
    expect(read("ii 7")).toBe(7);
    expect(pageNumberIn("Page iv")?.shown).toBe("iv");
  });

  it("gives the number as shown", () => expect(pageNumberIn("- l2 -")).toEqual({ series: "arabic", value: 12, shown: "12" }));
});

const n = (value: number): PageNumber => ({ series: "arabic", value, shown: String(value) });
const r = (value: number): PageNumber => ({ series: "roman", value, shown: "i" });
const keys = (...list: (number | PageNumber | null)[]) => list.map((k, page) => ({ page, key: typeof k === "number" ? n(k) : k }));

describe("the new order", () => {
  it("leaves pages that are in order", () => expect(collateOrder(keys(1, 2, 3), "follow")).toEqual([0, 1, 2]));
  it("turns a reversed stack round", () => expect(collateOrder(keys(4, 3, 2, 1), "follow")).toEqual([3, 2, 1, 0]));
  it("sorts a shuffled one", () => expect(collateOrder(keys(3, 1, 5, 2, 4), "follow")).toEqual([1, 3, 0, 4, 2]));
  it("keeps equal numbers as they were", () => expect(collateOrder(keys(2, 1, 2, 1), "follow")).toEqual([1, 3, 0, 2]));
  it("keeps a page with no number behind the page before it", () =>
    expect(collateOrder(keys(null, 2, null, null, 1, null), "follow")).toEqual([0, 4, 5, 1, 2, 3]));
  it("moves pages with no number to the end", () => expect(collateOrder(keys(null, 2, null, 1), "end")).toEqual([3, 1, 0, 2]));
  it("puts roman before arabic", () => expect(collateOrder(keys(1, r(2), 2, r(1)), "follow")).toEqual([3, 1, 0, 2]));
  it("changes only the places of the pages that take part", () => {
    const entries = [
      { page: 1, key: n(9) },
      { page: 3, key: n(8) },
      { page: 4, key: null },
      { page: 6, key: n(7) },
    ];
    expect(collateOrder(entries, "follow", 8)).toEqual([0, 6, 2, 3, 4, 5, 1, 7]);
    expect(collateOrder(entries, "end", 8)).toEqual([0, 6, 2, 3, 1, 5, 4, 7]);
  });
});

describe("what needs an answer", () => {
  const entries = (...found: (number | null)[]): CollateEntry[] => found.map((v, page) => readEntry(page, v === null ? null : n(v)));
  const answer = (list: CollateEntry[], page: number, patch: Partial<CollateEntry>) => list.map((e) => (e.page === page ? { ...e, ...patch } : e));

  it("asks about pages with no number and pages with the same number", () => {
    const list = entries(1, null, 2, 2);
    expect(needingAnswer(list)).toEqual([1, 2, 3]);
    expect(duplicates(list).get(3)).toEqual([2, 3]);
    expect(canOrder(list)).toBe(false);
  });
  it("accepts a typed number, and a page said to have none", () => {
    let list = answer(entries(1, null, 2, null), 1, { typed: "3", confirmed: true });
    list = answer(list, 3, { unnumbered: true, confirmed: true });
    expect(needingAnswer(list)).toEqual([]);
    expect(numberFor(list[1])?.value).toBe(3);
    expect(numberFor(list[3])).toBeNull();
    expect(canOrder(list)).toBe(true);
  });
  it("does not accept a typed text with no number", () => {
    expect(needingAnswer(answer(entries(1, 2), 0, { typed: "", confirmed: true }))).toEqual([0]);
  });
  it("settles a duplicate when each page is confirmed, or one is corrected", () => {
    const list = entries(1, 2, 2);
    const one = answer(list, 1, { confirmed: true });
    expect(needingAnswer(one)).toEqual([2]);
    expect(needingAnswer(answer(one, 2, { confirmed: true }))).toEqual([]);
    expect(needingAnswer(answer(list, 2, { typed: "3", confirmed: true }))).toEqual([]);
  });
  it("wants two numbered pages", () => {
    const list = answer(entries(1, null), 1, { unnumbered: true });
    expect(needingAnswer(list)).toEqual([]);
    expect(canOrder(list)).toBe(false);
  });
});

describe("the parts of the summary and of the area", () => {
  it("lists missing numbers", () => {
    expect(formatRuns(missingRuns([n(16), n(18), n(117), n(121), r(1), null]))).toBe("17, 19–116, 118–120");
    expect(formatRuns(missingRuns([n(1), n(4)]))).toBe("2, 3");
    expect(formatRuns(missingRuns([1, 3, 5, 7, 9].map(n)), 2)).toBe("2, 4 and 2 more");
    expect(missingRuns([n(5), n(5)])).toEqual([]);
  });
  it("mirrors the area on every second page only when asked", () => {
    const area: PageArea = [0.6, 0.9, 0.9, 1];
    expect(areaAt(area, 0, true)).toEqual(area);
    expect(areaAt(area, 1, false)).toEqual(area);
    expect(areaAt(area, 1, true).map((v) => +v.toFixed(2))).toEqual([0.1, 0.9, 0.4, 1]);
  });
  it("limits the pixels drawn for a large area", () => {
    expect(areaPixels(612, 792, [0.3, 0.9, 0.7, 1], 300).dpi).toBe(300);
    const big = areaPixels(5000, 5000, [0, 0, 1, 1], 300);
    const [x0, y0, x1, y1] = big.box;
    expect((x1 - x0) * (y1 - y0)).toBeLessThan(4_200_000);
    expect(big.dpi).toBeLessThan(300);
  });
});

// ---- The engine ---------------------------------------------------------------

const AREA: PageArea = [0.3, 0.9, 0.7, 1];
const numbered = (...values: number[]) => makePdf(values.map((v) => t("F1", 24, 80, 100, `Body ${v}`) + t("F1", 12, 290, 760, `- ${v} -`)));
const opened = (bytes: Uint8Array, password?: string) => {
  const engine = createEngine(mupdf);
  engine.open(bytes, password);
  return engine;
};
const order = (bytes: Uint8Array, password?: string) => validatePdf(bytes, password).text.map((text) => Number(/Body (\d+)/.exec(text)![1]));

describe("the engine", () => {
  it("reads only the text inside the area", () => {
    const engine = opened(numbered(7));
    expect(engine.pageAreaText(0, AREA)).toBe("- 7 -");
    expect(engine.pageAreaText(0, [0, 0, 1, 0.2])).toBe("Body 7");
    expect(engine.pageAreaText(0, [0, 0.4, 1, 0.6])).toBe("");
  });

  it("draws the area only", () => {
    const image = opened(numbered(7)).areaImage(0, AREA, 300);
    // Forty percent of 612 pt and a tenth of 792 pt, with a little more around, at 300 to the inch.
    expect([image.width, image.height]).toEqual([1054, 348]);
    expect(image.pixels.some((gray) => gray < 100)).toBe(true);
    expect(opened(numbered(7)).areaImage(0, [0, 0.4, 1, 0.6], 150).pixels.every((gray) => gray === 255)).toBe(true);
  });

  it("puts the pages in order as one undo step", () => {
    const engine = opened(numbered(3, 1, 2));
    const info = engine.orderPages([1, 2, 0]);
    expect(info.history.ids).toHaveLength(1);
    expect(order(engine.save().bytes!)).toEqual([1, 2, 3]);
    engine.undo();
    expect(order(engine.save().bytes!)).toEqual([3, 1, 2]);
  });

  it("refuses an order that does not name each page one time", () => {
    const engine = opened(numbered(1, 2, 3));
    for (const bad of [[0, 1], [0, 1, 1], [0, 1, 3], [0, 1, 2, 3], [0, 1, 1.5]]) {
      expect(() => engine.orderPages(bad)).toThrow("each page one time");
    }
  });

  it("holds a protected document to its protection, as for a move", () => {
    const owner = opened(numbered(2, 1));
    owner.setSecurity({ permissionsPassword: "owner", permissions: { ...ALL_PERMISSIONS, edit: false, assemble: false }, method: "aes-128" });
    const reader = opened(owner.save().bytes!);
    expect(() => reader.movePages([1], 0)).toThrow(/has protection.*change its pages/);
    expect(() => reader.orderPages([1, 0])).toThrow(/has protection.*change its pages/);
  });
});
