import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createEngine } from "../src/engine/engine";
import { searchPages, type SearchOptions } from "../src/engine/search";
import type { Quad } from "../src/engine/types";
import { mupdf } from "./helpers";

/** A line of text: its distance from the top of the page, then the text. */
type Line = [number, string];

/** A PDF with a page for each list of lines, in Helvetica (WinAnsi, so accented Latin works). */
function makePdf(pages: Line[][], rotate: 0 | 90 | 180 | 270 = 0): Uint8Array {
  const doc = new mupdf.PDFDocument();
  const simple = new mupdf.Font("Helvetica");
  const font = doc.addSimpleFont(simple, "Latin");
  for (const lines of pages) {
    const content = lines
      .map(([top, text]) => {
        const hex = [...text].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
        return `BT /F1 12 Tf 72 ${792 - top} Td <${hex}> Tj ET`;
      })
      .join("\n");
    const resources = doc.addObject({ Font: { F1: font } });
    doc.insertPage(-1, doc.addPage([0, 0, 612, 792], rotate, resources, content));
  }
  const bytes = doc.saveToBuffer("").asUint8Array().slice();
  simple.destroy();
  doc.destroy();
  return bytes;
}

const open = (bytes: Uint8Array) => mupdf.Document.openDocument(bytes, "application/pdf").asPDF()!;

function search(lines: Line[], query: string, options: SearchOptions = {}) {
  const doc = open(makePdf([lines]));
  const found = searchPages(doc, query, options, 0, 1)[0]?.hits ?? [];
  doc.destroy();
  return found;
}

const matches = (lines: Line[], query: string, options?: SearchOptions) =>
  search(lines, query, options).map((h) => h.match);

const expectQuad = (got: Quad, want: Quad) => got.forEach((v, i) => expect(v).toBeCloseTo(want[i], 1));

describe("matching", () => {
  const animals: Line[] = [[100, "Cat catalog cat, bobcat CAT."]];

  it("ignores case unless asked, and reports the page's own text", () => {
    expect(matches(animals, "cat")).toEqual(["Cat", "cat", "cat", "cat", "CAT"]);
    expect(matches(animals, "cat", { matchCase: true })).toEqual(["cat", "cat", "cat"]);
    expect(matches(animals, "CAT", { matchCase: true })).toEqual(["CAT"]);
  });

  it("finds whole words only when asked", () => {
    expect(matches(animals, "cat", { wholeWord: true })).toEqual(["Cat", "cat", "CAT"]);
    expect(matches(animals, "cat", { wholeWord: true, matchCase: true })).toEqual(["cat"]);
    expect(matches(animals, "cat,", { wholeWord: true })).toEqual(["cat,"]);
  });

  it("gives several hits on a line, left to right, with their surroundings", () => {
    const hits = search([[100, "alpha beta   alpha gamma alpha"]], "alpha");
    expect(hits).toHaveLength(3);
    expect(hits.map((h) => h.quads.length)).toEqual([1, 1, 1]);
    expect(hits[0].quads[0][0]).toBeLessThan(hits[1].quads[0][0]);
    expect(hits[1]).toMatchObject({ before: "alpha beta ", match: "alpha", after: " gamma alpha" });
  });

  it("keeps the surroundings to about 40 characters", () => {
    const lines: Line[] = [[100, "a".repeat(30) + " bbbbbbbbbbbbbbb"], [114, "needle"], [128, "ccccccccccccccc " + "d".repeat(30)]];
    const [hit] = search(lines, "needle");
    expect(hit.before).toHaveLength(40);
    expect(hit.after).toHaveLength(40);
  });

  it("finds nothing for a missing, empty or blank query", () => {
    for (const query of ["zebra", "", "   \n "]) expect(search(animals, query)).toEqual([]);
  });

  it("takes punctuation in the query literally", () => {
    const lines: Line[] = [[100, "f(x) = a.b [1] c:\\d a+b* ^$|?{} /"]];
    for (const query of ["f(x)", "a.b", "[1]", "c:\\d", "a+b*", "^$|?{}", "/"]) {
      expect(matches(lines, query)).toEqual([query]);
    }
  });

  it("ignores the case of non-ASCII letters", () => {
    const lines: Line[] = [[100, "Été à Zürich, ÉTÉ, été."]];
    expect(matches(lines, "été")).toEqual(["Été", "ÉTÉ", "été"]);
    expect(matches(lines, "ZÜRICH")).toEqual(["Zürich"]);
    expect(matches(lines, "été", { matchCase: true })).toEqual(["été"]);
    // Typed as a letter and a combining accent.
    expect(matches(lines, "Zu\u{308}rich")).toEqual(["Zürich"]);
    expect(matches(lines, "t", { wholeWord: true })).toEqual([]);
  });
});

describe("wrapped lines", () => {
  const paragraph: Line[] = [
    [100, "We saw the quick brown"],
    [114, "fox jumping over a produc-"],
    [128, "tion line at a well-"],
    [142, "known plant."],
  ];

  it("finds a phrase across a line break, with a quad on each line", () => {
    const [hit] = search(paragraph, "brown   fox");
    expect(hit).toMatchObject({ match: "brown fox", before: "We saw the quick " });
    expect(hit.quads).toHaveLength(2);
    expect(hit.quads[0][1]).toBeLessThan(hit.quads[1][1]);
  });

  it("finds a word hyphenated at a line end, with or without the hyphen", () => {
    expect(matches(paragraph, "production line")).toEqual(["produc-tion line"]);
    expect(matches(paragraph, "well-known")).toEqual(["well-known"]);
    expect(matches(paragraph, "wellknown")).toEqual(["well-known"]);
    expect(search(paragraph, "production")[0].quads).toHaveLength(2);
    expect(matches(paragraph, "tion", { wholeWord: true })).toEqual([]);
    expect(matches(paragraph, "production", { wholeWord: true })).toEqual(["produc-tion"]);
  });

  it("wraps on rotated pages too", () => {
    for (const rotate of [90, 180, 270] as const) {
      const doc = open(makePdf([paragraph], rotate));
      const found = searchPages(doc, "brown fox", {}, 0, 1)[0]?.hits ?? [];
      expect(found.map((h) => h.quads.length)).toEqual([2]);
      doc.destroy();
    }
  });

  it("does not join separate paragraphs", () => {
    expect(matches([[100, "end of one"], [400, "start of two"]], "one start")).toEqual([]);
  });
});

describe("pages", () => {
  const bytes = makePdf([1, 2, 3, 4, 5].map((n): Line[] => [[100, n === 3 ? "nothing here" : "target " + n]]));

  it("searches only the range asked for and leaves out pages without hits", () => {
    const doc = open(bytes);
    const pages = (from: number, count: number) => searchPages(doc, "target", {}, from, count).map((p) => p.page);
    expect(pages(0, 5)).toEqual([0, 1, 3, 4]);
    expect(pages(1, 3)).toEqual([1, 3]);
    expect(pages(2, 1)).toEqual([]);
    expect(pages(3, 100)).toEqual([3, 4]);
    expect(pages(5, 2)).toEqual([]);
    expect(pages(0, 0)).toEqual([]);
    doc.destroy();
  });

  it("skips a page that fails to load", () => {
    const doc = open(bytes);
    const failing = {
      countPages: () => doc.countPages(),
      loadPage(index: number) {
        if (index === 1) throw new Error("damaged");
        return doc.loadPage(index);
      },
    } as unknown as typeof doc;
    expect(searchPages(failing, "target", {}, 0, 5).map((p) => p.page)).toEqual([0, 3, 4]);
    doc.destroy();
  });
});

describe("quads", () => {
  for (const rotate of [0, 90, 180, 270] as const) {
    it(`agree with selectText on a page rotated ${rotate} degrees`, () => {
      const bytes = makePdf([[[100, "Some words before the target phrase and after."], [114, "A second line."]]], rotate);
      const engine = createEngine(mupdf);
      engine.open(bytes);
      const doc = open(bytes);
      for (const query of ["target phrase", "after. A second"]) {
        const [hit] = searchPages(doc, query, {}, 0, 1)[0].hits;
        // A point just inside the start or the end of a quad, halfway up it.
        const inside = (q: Quad, end: boolean): [number, number] => {
          const left = [(q[0] + q[4]) / 2, (q[1] + q[5]) / 2];
          const right = [(q[2] + q[6]) / 2, (q[3] + q[7]) / 2];
          const [a, b] = end ? [right, left] : [left, right];
          const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
          return [a[0] + (b[0] - a[0]) / length, a[1] + (b[1] - a[1]) / length];
        };
        const selected = engine.selectText(0, inside(hit.quads[0], false), inside(hit.quads[hit.quads.length - 1], true));
        expect(selected.text.replace(/\s+/g, " ")).toBe(query);
        expect(hit.quads).toHaveLength(selected.quads.length);
        hit.quads.forEach((q, i) => expectQuad(q, selected.quads[i]));
      }
      doc.destroy();
    });
  }
});

const large = path.resolve(import.meta.dirname, "..", "bench", "corpus", "text-5000.pdf");

describe.skipIf(!fs.existsSync(large))("speed on text-5000.pdf", () => {
  it("searches the whole document", { timeout: 600_000 }, () => {
    const doc = open(new Uint8Array(fs.readFileSync(large)));
    const pages = doc.countPages();
    for (const query of ["zebra crossing", "inventory throughput", "the"]) {
      const started = performance.now();
      let hits = 0;
      for (let from = 0; from < pages; from += 50) {
        for (const page of searchPages(doc, query, {}, from, 50)) hits += page.hits.length;
      }
      const seconds = (performance.now() - started) / 1000;
      process.stdout.write(`search "${query}": ${hits} hits, ${seconds.toFixed(2)} s, ${Math.round(pages / seconds)} pages/s\n`);
      // Generous, to catch a large slowdown without failing on a busy machine.
      expect(seconds).toBeLessThan(180);
    }
    doc.destroy();
  });
});
