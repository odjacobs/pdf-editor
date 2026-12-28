/// Comparing two versions of a document: pairs of PDFs made here, what is
/// reported of them, the report, and that a long pair stays lined up.
import { describe, expect, it } from "vitest";
import { alignPages, diff } from "../src/engine/compare-diff";
import { pageLines, pageTokens, tokenize } from "../src/engine/compare-text";
import { categoryOf, countChanges, describe as say } from "../src/engine/compare-summary";
import type { CompareOptions } from "../src/engine/compare-types";
import { createEngine } from "../src/engine/engine";
import { PASSWORD_REQUIRED } from "../src/engine/types";
import { makePdf, mupdf, qpdfAvailable, rule, t, validatePdf } from "./helpers";

const lines = (texts: string[], top = 80) => texts.map((text, i) => t("F1", 12, 72, top + i * 18, text)).join("");
const PARAGRAPH = [
  "The warehouse receives goods every weekday morning.",
  "Each delivery is checked against its purchase order",
  "before anything is moved onto the shelves.",
];

function start(open: Uint8Array, other: Uint8Array, options: Partial<CompareOptions> = {}, password?: string) {
  const engine = createEngine(mupdf);
  engine.open(open);
  engine.compareStart(other, { openIs: "new", content: "all", ...options }, password);
  return engine;
}

function finish(engine: ReturnType<typeof createEngine>, stretch = 7) {
  for (let i = 0; !engine.compareStep(stretch).finished; i++) if (i > 10_000) throw new Error("Never finishes");
  return engine.compareResult();
}

/** Compare the older version with the newer, which is the open one. */
const compare = (older: Uint8Array, newer: Uint8Array, options: Partial<CompareOptions> = {}) => finish(start(newer, older, options));

/** A picture of one flat colour, placed on page `at` with its top-left corner given. */
function picture(pages: string[], at: number, rgb: [number, number, number], x: number, top: number) {
  return makePdf(
    pages.map((content, n) => (n === at ? `${content}q 100 0 0 60 ${x} ${792 - top - 60} cm /Im Do Q\n` : content)),
    (doc, page, n) => {
      if (n !== at) return;
      const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 8, 8], false);
      const pixels = pixmap.getPixels();
      for (let i = 0; i < pixels.length; i++) pixels[i] = rgb[i % 3];
      const images = doc.newDictionary();
      images.put("Im", doc.addImage(new mupdf.Image(pixmap)));
      // The resources are the page's own, so that other pages have no picture.
      const resources = doc.newDictionary();
      resources.put("Font", page.get("Resources").get("Font"));
      resources.put("XObject", images);
      page.put("Resources", resources);
    },
  );
}

describe("the lists underneath", () => {
  it("finds the stretches that differ", () => {
    expect(diff([1, 2, 3], [1, 2, 3])).toEqual([]);
    expect(diff([1, 2, 3, 4], [1, 9, 3, 4])).toEqual([{ aStart: 1, aEnd: 2, bStart: 1, bEnd: 2 }]);
    expect(diff([1, 2, 3], [1, 7, 8, 2, 3])).toEqual([{ aStart: 1, aEnd: 1, bStart: 1, bEnd: 3 }]);
    expect(diff([5, 1, 2], [1, 2])).toEqual([{ aStart: 0, aEnd: 1, bStart: 0, bEnd: 0 }]);
  });

  it("puts any two lists together again from the stretches", () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let round = 0; round < 300; round++) {
      const a = Array.from({ length: random(30) }, () => random(5));
      const b = Array.from({ length: random(30) }, () => random(5));
      const made: number[] = [];
      let at = 0;
      for (const h of diff(a, b)) {
        made.push(...a.slice(at, h.aStart), ...b.slice(h.bStart, h.bEnd));
        at = h.aEnd;
      }
      expect([...made, ...a.slice(at)]).toEqual(b);
    }
  });

  it("lines pages up around one put in and one taken out", () => {
    const match = (a: string, b: string) => (i: number, j: number) => (a[i] === b[j] ? 1 : 0);
    const show = (a: string, b: string) => alignPages(a.length, b.length, match(a, b)).map((p) => `${p.a ?? "-"}${p.b ?? "-"}`);
    expect(show("abcd", "abxcd")).toEqual(["00", "11", "-2", "23", "34"]);
    expect(show("abcd", "acd")).toEqual(["00", "1-", "21", "32"]);
    // A page rewritten between two that match is taken for the same page.
    expect(show("abc", "axc")).toEqual(["00", "11", "22"]);
    expect(show("ab", "xyz")).toEqual(["-0", "-1", "-2", "0-", "1-"].sort((p, q) => (p[0] === "-" ? 1 : 0) - (q[0] === "-" ? 1 : 0)));
  });

  it("lines up thousands of pages within a band", () => {
    const n = 3000;
    const pairs = alignPages(n, n + 1, (i, j) => (i === (j < 1500 ? j : j - 1) && j !== 1500 ? 1 : 0));
    expect(pairs).toHaveLength(n + 1);
    expect(pairs[1500]).toEqual({ a: null, b: 1500 });
    expect(pairs[n]).toEqual({ a: n - 1, b: n });
  });
});

describe("text", () => {
  const before = makePdf([lines(PARAGRAPH)]);

  it("reports nothing for the same file, and for the same words set again", () => {
    expect(compare(before, before).changes).toEqual([]);
    const reflowed = makePdf([lines(["The warehouse receives goods every weekday morning. Each", "delivery is checked against its pur-", "chase order before anything is moved onto the shelves."])]);
    expect(compare(before, reflowed, { content: "text" }).changes).toEqual([]);
  });

  it("finds a changed word and where it is in both", () => {
    const after = makePdf([lines([PARAGRAPH[0].replace("weekday", "Tuesday"), ...PARAGRAPH.slice(1)])]);
    const { changes, pairs, complete } = compare(before, after);
    expect(complete).toBe(true);
    expect(pairs).toEqual([{ old: 0, new: 0 }]);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ kind: "replaced", what: "text", oldText: "weekday", newText: "Tuesday", oldPage: 0, newPage: 0 });
    for (const quads of [changes[0].oldQuads, changes[0].newQuads]) {
      expect(quads).toHaveLength(1);
      // On the first line, to the right of "The warehouse receives goods every".
      expect(quads[0][0]).toBeGreaterThan(250);
      expect(quads[0][1]).toBeGreaterThan(65);
      expect(quads[0][5]).toBeLessThan(90);
    }
    expect(say(changes[0])).toBe("“weekday” changed to “Tuesday”");
  });

  it("finds words put in and taken out, and says where they were", () => {
    const after = makePdf([lines([PARAGRAPH[0], PARAGRAPH[1], "and counted twice before anything is moved onto the shelves."])]);
    const added = compare(before, after).changes;
    expect(added).toMatchObject([{ kind: "inserted", newText: "and counted twice", oldQuads: [], newAt: null }]);
    expect(added[0].oldAt).not.toBeNull();
    const removed = compare(after, before).changes;
    expect(removed).toMatchObject([{ kind: "deleted", oldText: "and counted twice", newQuads: [] }]);
    expect(removed[0].newAt![1]).toBeGreaterThan(80);
  });

  it("finds a paragraph put in", () => {
    const extra = ["Damaged cartons are set aside and photographed", "so that the carrier can be told the same day."];
    const after = makePdf([lines([...extra, ...PARAGRAPH])]);
    const { changes } = compare(before, after);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ kind: "inserted", what: "text" });
    expect(changes[0].newText).toContain("Damaged cartons are set aside");
    expect(changes[0].newQuads).toHaveLength(2);
  });

  it("tells words that moved as moved", () => {
    const tail = "Returns are booked in on Fridays.";
    const older = makePdf([lines([tail, ...PARAGRAPH])]);
    const newer = makePdf([lines([...PARAGRAPH, tail])]);
    const { changes } = compare(older, newer);
    expect(changes).toMatchObject([{ kind: "moved", what: "text" }]);
    expect(changes[0].oldQuads[0][1]).toBeLessThan(changes[0].newQuads[0][1]);
  });

  it("swaps which of the two is the older", () => {
    const after = makePdf([lines([PARAGRAPH[0].replace("weekday", "Tuesday"), ...PARAGRAPH.slice(1)])]);
    const { changes } = finish(start(before, after, { openIs: "old" }));
    expect(changes).toMatchObject([{ oldText: "weekday", newText: "Tuesday" }]);
  });
});

describe("pages", () => {
  const chapter = (n: number) => lines([`Chapter ${n}`, `This chapter is about subject number ${n} and nothing else.`, `Its own word is item${n * 37}.`]);
  const five = [1, 2, 3, 4, 5].map(chapter);

  it("reports a page put in once, not every page after it", () => {
    const { changes, pairs } = compare(makePdf(five), makePdf([...five.slice(0, 2), chapter(99), ...five.slice(2)]));
    expect(changes).toMatchObject([{ kind: "inserted", what: "page", oldPage: null, newPage: 2 }]);
    expect(changes[0].newText).toContain("Chapter 99");
    expect(pairs).toHaveLength(6);
    expect(pairs[3]).toEqual({ old: 2, new: 3 });
  });

  it("reports a page taken out", () => {
    const { changes } = compare(makePdf(five), makePdf([five[0], ...five.slice(2)]));
    expect(changes).toMatchObject([{ kind: "deleted", what: "page", oldPage: 1, newPage: null }]);
  });

  it("lines up pages with no words by their look", () => {
    const drawn = (n: number) => `${40 + n * 90} ${100 + n * 100} 120 80 re f\n`;
    const { changes } = compare(makePdf([0, 1, 2, 3].map(drawn)), makePdf([0, 1, 4, 2, 3].map(drawn)));
    expect(changes).toMatchObject([{ kind: "inserted", what: "page", newPage: 2 }]);
  });

  it("compares only the pages asked for", () => {
    const newer = makePdf([chapter(1), chapter(20), chapter(3), chapter(40), chapter(5)]);
    const { changes, pairs } = compare(makePdf(five), newer, { openPages: [2, 3], otherPages: [2, 3] });
    expect(pairs).toEqual([{ old: 2, new: 2 }, { old: 3, new: 3 }]);
    expect(changes.every((c) => c.newPage === 3)).toBe(true);
    expect(changes.length).toBeGreaterThan(0);
  });

  it("reports a changed page size", () => {
    const base = makePdf([lines(PARAGRAPH)]);
    const wider = makePdf([lines(PARAGRAPH)], (_doc, page) => page.put("MediaBox", [0, 0, 700, 792]));
    expect(compare(base, wider).changes).toMatchObject([{ what: "page", kind: "changed", oldText: "612 × 792 pt", newText: "700 × 792 pt" }]);
    expect(compare(base, wider, { content: "text" }).changes).toEqual([]);
  });
});

describe("what is not text", () => {
  const text = [lines(PARAGRAPH)];

  it("finds a changed picture, and leaves it alone when comparing text only", () => {
    const red = picture(text, 0, [220, 30, 30], 200, 300);
    const blue = picture(text, 0, [30, 30, 220], 200, 300);
    const { changes } = compare(red, blue);
    expect(changes).toMatchObject([{ kind: "changed", what: "graphics" }]);
    const [x0, y0, , , , , x1, y1] = changes[0].newQuads[0];
    expect([x0, y0]).toEqual([200, 300]);
    expect(x1).toBeGreaterThanOrEqual(300);
    expect(y1).toBeGreaterThanOrEqual(360);
    expect(compare(red, blue, { content: "text" }).changes).toEqual([]);
    expect(compare(red, red).changes).toEqual([]);
  });

  it("says whether a picture or a line was added or removed", () => {
    const plain = makePdf(text);
    expect(compare(plain, picture(text, 0, [0, 120, 0], 72, 400)).changes).toMatchObject([{ kind: "inserted", what: "graphics" }]);
    expect(compare(makePdf([text[0] + rule(72, 500, 400, 500)]), plain).changes).toMatchObject([{ kind: "deleted", what: "graphics" }]);
  });

  it("does not take a change of words for a change of drawing", () => {
    const older = makePdf([lines(PARAGRAPH) + rule(72, 500, 400, 500)]);
    const newer = makePdf([lines(["Entirely different words stand on this line now.", ...PARAGRAPH.slice(1)]) + rule(72, 500, 400, 500)]);
    expect(compare(older, newer).changes.filter((c) => c.what === "graphics")).toEqual([]);
  });

  it("draws shadings without upsetting MuPDF", () => {
    const shaded = (colour: string) =>
      makePdf(["q 100 100 200 100 re W n /S sh Q\n"], (doc, page) => {
        const fn = doc.newDictionary();
        fn.put("FunctionType", 2);
        fn.put("Domain", [0, 1]);
        fn.put("C0", [1, 1, 1]);
        fn.put("C1", colour === "red" ? [1, 0, 0] : [0, 0, 1]);
        fn.put("N", 1);
        const shade = doc.newDictionary();
        shade.put("ShadingType", 2);
        shade.put("ColorSpace", doc.newName("DeviceRGB"));
        shade.put("Coords", [100, 0, 300, 0]);
        shade.put("Function", fn);
        const all = doc.newDictionary();
        all.put("S", shade);
        const resources = doc.newDictionary();
        resources.put("Shading", all);
        page.put("Resources", resources);
      });
    for (let i = 0; i < 20; i++) expect(compare(shaded("red"), shaded("blue")).changes).toMatchObject([{ what: "graphics", kind: "changed" }]);
  });

  it("reports comments added, changed and removed", () => {
    const plain = makePdf(text);
    const engine = createEngine(mupdf);
    engine.open(plain);
    engine.addAnnotation(0, { type: "Text", at: [300, 300], text: "Check this figure", color: [1, 1, 0] });
    const commented = engine.save({ optimize: true }).bytes!;
    const added = compare(plain, commented).changes;
    expect(added).toMatchObject([{ kind: "inserted", what: "comment", newText: "Check this figure" }]);
    expect(compare(commented, plain).changes).toMatchObject([{ kind: "deleted", what: "comment" }]);
    engine.updateAnnotation(0, engine.getAnnotations(0)[0].id, { text: "Checked" });
    expect(compare(commented, engine.save({ optimize: true }).bytes!).changes).toMatchObject([{ kind: "changed", what: "comment", oldText: "Check this figure", newText: "Checked" }]);
    expect(compare(commented, commented).changes).toEqual([]);
    expect(compare(plain, commented, { content: "text" }).changes).toEqual([]);
  });
});

describe("holding the other file", () => {
  const before = makePdf([lines(PARAGRAPH)]);
  const after = makePdf([lines([PARAGRAPH[0].replace("weekday", "Tuesday"), ...PARAGRAPH.slice(1)])]);

  it("asks for its password", () => {
    const locked = createEngine(mupdf);
    locked.open(before);
    const doc = mupdf.Document.openDocument(before, "application/pdf").asPDF()!;
    const bytes = doc.saveToBuffer("encrypt=aes-256,user-password=open,owner-password=own,permissions=-1").asUint8Array().slice();
    const engine = createEngine(mupdf);
    engine.open(after);
    const options: CompareOptions = { openIs: "new", content: "all" };
    expect(() => engine.compareStart(bytes, options)).toThrow(PASSWORD_REQUIRED);
    expect(() => engine.compareStart(bytes, options, "wrong")).toThrow(PASSWORD_REQUIRED);
    engine.compareStart(bytes, options, "open");
    expect(finish(engine).changes).toHaveLength(1);
  });

  it("can be stopped part way, started over, and let go", () => {
    const engine = start(after, before);
    const progress = engine.compareStep(1);
    expect(progress).toMatchObject({ done: 1, total: 3, finished: false });
    expect(engine.compareResult()).toMatchObject({ complete: false, compared: 0, changes: [] });
    engine.compareRestart({ openIs: "old", content: "text" });
    expect(finish(engine).changes).toMatchObject([{ oldText: "Tuesday", newText: "weekday" }]);
    engine.compareRelease();
    expect(() => engine.compareStep(1)).toThrow("no comparison");
  });

  it("draws a page of either", () => {
    const engine = start(after, before);
    for (const of of ["open", "other"] as const) {
      const drawn = engine.comparePicture(of, 0, 0.5);
      expect([drawn.width, drawn.height]).toEqual([306, 396]);
      expect(drawn.pixels.byteLength).toBe(306 * 396 * 4);
    }
  });
});

describe("the report", () => {
  it("is a sound PDF with a summary and the marked pages, and leaves the document alone", () => {
    const pages = [1, 2, 3].map((n) => lines([`Section ${n} of the handbook`, ...PARAGRAPH]));
    const older = picture(pages, 2, [200, 0, 0], 200, 300);
    const newer = picture([pages[0].replace("weekday", "Tuesday"), lines(["A wholly new page about forklifts and their keys."]), pages[1], pages[2]], 3, [0, 0, 200], 200, 300);
    const engine = start(newer, older);
    const result = finish(engine);
    expect(countChanges(result.changes)).toMatchObject({ replaced: 1, page: 1, graphics: 1 });
    expect(result.changes.map(categoryOf)).toEqual(["replaced", "page", "graphics"]);

    const before = engine.save({ optimize: true }).bytes!;
    const report = engine.compareReport({ open: "new (copy).pdf", other: "old.pdf" });
    const { pages: count, text } = validatePdf(report);
    expect(qpdfAvailable()).toBe(true);
    // The summary; page 1 old and new; the added page; page 3 old and 4 new.
    expect(count).toBe(6);
    expect(text[0]).toContain("Comparison report");
    expect(text[0]).toContain("Old: old.pdf (3 pages)");
    expect(text[0]).toContain("New: new (copy).pdf (4 pages)");
    expect(text[0]).toContain("Replaced text: 1");
    expect(text[1]).toContain("weekday");
    expect(text[2]).toContain("Tuesday");
    expect(text[3]).toContain("forklifts");

    const doc = mupdf.Document.openDocument(report, "application/pdf") as InstanceType<typeof mupdf.PDFDocument>;
    const marks = (n: number) => doc.loadPage(n).getAnnotations().map((a) => a.getType());
    expect(marks(1)).toEqual(["StrikeOut", "FreeText"]);
    expect(marks(2)).toEqual(["Highlight", "FreeText"]);
    expect(marks(3)).toEqual(["Square", "FreeText"]);
    expect(marks(4)).toEqual(["Square", "FreeText"]);
    expect(marks(5)).toEqual(["Square", "FreeText"]);
    // The picture came across with its data.
    const colour = (n: number) => {
      const pixels = doc.loadPage(n).toPixmap([1, 0, 0, 1, 0, 0], mupdf.ColorSpace.DeviceRGB, false, false).getPixels();
      const at = (330 * 612 + 250) * 3;
      return [...pixels.slice(at, at + 3)];
    };
    expect(colour(4)).toEqual([200, 0, 0]);
    expect(colour(5)).toEqual([0, 0, 200]);
    expect(engine.save({ optimize: true }).bytes).toHaveLength(before.length);
    expect(engine.getAnnotations(0)).toEqual([]);
  });

  it("says when there is nothing to report", () => {
    const same = makePdf([lines(PARAGRAPH)]);
    const engine = start(same, same);
    finish(engine);
    const { pages, text } = validatePdf(engine.compareReport({ open: "a.pdf", other: "b.pdf" }));
    expect(pages).toBe(1);
    expect(text[0]).toContain("The program found no differences.");
  });
});

describe("a long document", () => {
  const WORDS = "stock shelf pallet order carton label count bay truck invoice picker ledger dock scanner".split(" ");
  const page = (n: number) =>
    lines(Array.from({ length: 36 }, (_, line) => Array.from({ length: 10 }, (_, i) => WORDS[(n * 7 + line * 3 + i * (1 + (n % 5))) % WORDS.length]).join(" ") + ` ref${n}-${line}`));
  const older = Array.from({ length: 220 }, (_, n) => page(n));

  it("stays lined up around a page put in half way, and is quick", () => {
    const newer = [...older.slice(0, 110), page(5000), ...older.slice(110)];
    newer[200] = newer[200].replace("ref199-4", "ref199-changed");
    const [a, b] = [makePdf(older), makePdf(newer)];
    for (const content of ["text", "all"] as const) {
      const began = performance.now();
      const { changes, pairs } = compare(a, b, { content });
      const took = performance.now() - began;
      console.log(`compare, 220 and 221 pages of about 400 words, ${content}: ${(took / 1000).toFixed(2)} s`);
      expect(pairs).toHaveLength(221);
      expect(changes).toMatchObject([
        { kind: "inserted", what: "page", newPage: 110 },
        { kind: "replaced", oldPage: 199, newPage: 200 },
      ]);
      expect(took).toBeLessThan(60_000);
    }
  }, 120_000);
});

describe("reading pages quickly", () => {
  const sheet = (n: number) => lines([`Sheet ${n}`, ...PARAGRAPH, `Filed under number ${n * 13}.`]);

  it("goes through hundreds of pages that are the same in little time", () => {
    const same = makePdf(Array.from({ length: 500 }, (_, n) => sheet(n)));
    const began = performance.now();
    const { changes, pairs, complete } = compare(same, same, { content: "text" });
    const took = performance.now() - began;
    console.log(`compare, 500 pages against themselves: ${(took / 1000).toFixed(2)} s`);
    expect([complete, pairs.length, changes.length]).toEqual([true, 500, 0]);
    // Under a second on an ordinary machine.
    expect(took).toBeLessThan(15_000);
  }, 60_000);

  it("finds the same differences in a long pair, in the same places", () => {
    const older = Array.from({ length: 60 }, (_, n) => sheet(n));
    const newer = [...older];
    newer[5] = lines([`Sheet 5`, PARAGRAPH[0].replace("weekday", "Tuesday"), ...PARAGRAPH.slice(1), `Filed under number 65.`]);
    newer[20] = lines([`Sheet 20`, PARAGRAPH[0], PARAGRAPH[2], `Filed under number 260.`]);
    newer[41] = lines([`Sheet 41`, ...PARAGRAPH, `Filed under number 533.`, "Returns are booked in on Fridays."]);
    newer.splice(50, 1);
    newer.splice(30, 0, lines(["A wholly new page about forklifts and their keys."]));
    const { changes, pairs } = compare(makePdf(older), makePdf(newer), { content: "text" });
    expect(pairs).toHaveLength(61);
    expect(changes.map((c) => [c.kind, c.what, c.oldPage, c.newPage, c.oldText, c.newText, ...[c.oldQuads, c.newQuads].map((q) => q.map((quad) => [Math.round(quad[0]), Math.round(quad[1])].join()).join(" "))])).toEqual([
      ["replaced", "text", 5, 5, "weekday", "Tuesday", "275,85", "275,85"],
      ["deleted", "text", 20, 20, "Each delivery is checked against its purchase order", "", "72,103", ""],
      ["inserted", "page", null, 30, "", "A wholly new page about forklifts and their keys.", "", ""],
      ["inserted", "text", 41, 42, "", "Returns are booked in on Fridays.", "", "72,157"],
      ["deleted", "page", 50, null, "Sheet 50 The warehouse receives goods every weekday morning. Each delivery", "", "", ""],
    ]);
  });

  it("finds by a page's lines of text the words that walking it finds", () => {
    const [bytes] = [
      makePdf([lines(["The goods are checked against the pur-", "chase order, item by item: 1,000 of 3.14 don't", "count; a dash - and a trailing one-", "Then more."], 80) + t("F1", 12, 72, 300, "A second block ends in a hy-") + t("F1", 12, 72, 500, "phen across blocks.")]),
    ];
    const doc = mupdf.Document.openDocument(bytes, "application/pdf") as InstanceType<typeof mupdf.PDFDocument>;
    const page = doc.loadPage(0);
    const words = (tokens: ReturnType<typeof pageTokens>) => tokens.map((token) => [token.key, token.text, token.space]);
    expect(words(tokenize(pageLines(page).split("\n")))).toEqual(words(pageTokens(page)));
    expect(words(pageTokens(page)).map(([key]) => key)).toContain("purchase");
  });

  it("says the same when the pages are read by another engine", () => {
    const older = makePdf(Array.from({ length: 30 }, (_, n) => sheet(n)));
    const newer = makePdf(Array.from({ length: 30 }, (_, n) => sheet(n === 7 ? 700 : n)));
    const whole = compare(older, newer);
    const engine = start(newer, older);
    const reader = start(newer, older);
    for (const side of ["old", "new"] as const) {
      engine.compareTake(side, structuredClone([...reader.compareRead(side, 0, 24), ...reader.compareRead(side, 24, 24)]));
    }
    expect(engine.compareStep(1)).toMatchObject({ done: 60 });
    expect(finish(engine)).toEqual(whole);
    expect(whole.changes.length).toBeGreaterThan(0);
  });
});
