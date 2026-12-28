import { describe, expect, it } from "vitest";
import type { HeaderFooter } from "../src/engine/organize-types";
import {
  choiceFromRange,
  firstPage,
  formatLength,
  formatRanges,
  fromPoints,
  inRange,
  marginErrors,
  moveBox,
  moveEdges,
  parseNumber,
  parseRanges,
  previewText,
  resolveRanges,
  sampleLabels,
  sizeName,
  STANDARD_SIZES,
  standardSize,
  toPoints,
  watermarkCenter,
} from "../src/components/organize/helpers";
import { batesNumber, expandSlot } from "../src/engine/stamping";

const all = (from: number, to: number) => ({ from, to, subset: "all" as const });

describe("page ranges", () => {
  it("reads runs, sorted and joined so no page is named twice", () => {
    expect(parseRanges("1-5, 8, 11-13", 20)).toEqual([all(0, 4), all(7, 7), all(10, 12)]);
    expect(parseRanges("8; 1 – 3, 2-4 5", 10)).toEqual([all(0, 4), all(7, 7)]);
    expect(formatRanges([all(0, 4), all(7, 7)])).toBe("1-5, 8");
  });

  it("says what is wrong", () => {
    const error = (text: string, pages = 10) => (parseRanges(text, pages) as { error: string }).error;
    expect(error("")).toBe("Type the page numbers, for example 1-5, 8.");
    expect(error("a")).toBe('"a" is not a page number or a page range such as 2-5.');
    expect(error("5-2")).toContain("Type the smaller page first");
    expect(error("0")).toBe("Page numbers must be from 1 to 10.");
    expect(error("11")).toBe("Page numbers must be from 1 to 10.");
    expect(error("2", 1)).toBe("This document has only 1 page.");
  });

  it("applies odd and even by page number", () => {
    const even = { from: 0, to: 4, subset: "even" as const };
    expect([0, 1, 2, 3, 4].filter((p) => inRange(even, p))).toEqual([1, 3]);
    expect(firstPage(even)).toBe(1);
    expect(firstPage({ from: 0, to: 0, subset: "even" })).toBeNull();
    expect(resolveRanges({ which: "range", text: "1, 3-6", subset: "even" }, 10, 0)).toEqual([
      { from: 2, to: 5, subset: "even" },
    ]);
    expect(resolveRanges({ which: "range", text: "1", subset: "even" }, 10, 0)).toHaveProperty("error");
  });

  it("handles the current page, single runs and existing ranges", () => {
    expect(resolveRanges({ which: "current", text: "", subset: "even" }, 5, 2)).toEqual([all(2, 2)]);
    expect(resolveRanges({ which: "range", text: "1, 3", subset: "all" }, 5, 0, true)).toHaveProperty("error");
    expect(choiceFromRange(all(0, 9), 10)).toMatchObject({ which: "all" });
    expect(choiceFromRange(all(2, 40), 10)).toMatchObject({ which: "range", text: "3-10" });
  });
});

describe("units and sizes", () => {
  it("converts exactly and rounds only for display", () => {
    expect(toPoints(1, "in")).toBe(72);
    expect(toPoints(25.4, "mm")).toBeCloseTo(72, 10);
    expect(fromPoints(toPoints(210, "mm"), "mm")).toBeCloseTo(210, 10);
    expect(formatLength(612, "in")).toBe("8.5");
    expect(formatLength(STANDARD_SIZES.A4.width, "mm")).toBe("210");
    expect(formatLength(NaN, "pt")).toBe("");
    expect(parseNumber("2,5")).toBe(2.5);
    expect(parseNumber("-.5")).toBe(-0.5);
    expect(parseNumber("1e3")).toBeNaN();
    expect(parseNumber("")).toBeNaN();
  });

  it("knows the standard sizes either way up", () => {
    expect(STANDARD_SIZES.Letter).toEqual({ width: 612, height: 792 });
    expect(STANDARD_SIZES.Legal).toEqual({ width: 612, height: 1008 });
    expect(STANDARD_SIZES.Tabloid).toEqual({ width: 792, height: 1224 });
    expect(STANDARD_SIZES.A4.width).toBeCloseTo(595.28, 2);
    expect(STANDARD_SIZES.A4.height).toBeCloseTo(841.89, 2);
    expect(standardSize("A5", "landscape").width).toBeCloseTo(595.28, 2);
    expect(sizeName({ width: 842, height: 595 })).toBe("A4");
    expect(sizeName({ width: 600, height: 600 })).toBeNull();
  });
});

describe("cropping", () => {
  const media = { width: 100, height: 200 };
  const none = { left: 0, top: 0, right: 0, bottom: 0 };

  it("keeps a moved edge on the sheet and short of the opposite one", () => {
    expect(moveEdges(none, media, { left: -5 }).left).toBe(0);
    expect(moveEdges({ ...none, right: 40 }, media, { left: 90 }).left).toBe(57);
    expect(moveBox({ left: 10, top: 10, right: 10, bottom: 10 }, 50, -50)).toEqual({ left: 20, right: 0, top: 0, bottom: 20 });
  });

  it("says which margins cannot be used", () => {
    expect(marginErrors(none, media)).toEqual({});
    expect(marginErrors({ ...none, left: NaN }, media)).toHaveProperty("left");
    expect(marginErrors({ ...none, left: 50, right: 50 }, media)).toHaveProperty("right");
  });
});

describe("page labels", () => {
  const sample = (style: "roman" | "ROMAN" | "letters" | "decimal" | "none", start: number, n = 3, prefix = "") =>
    sampleLabels({ from: 0, style, prefix, start }, n);

  it("counts in every style", () => {
    expect(sample("roman", 1)).toEqual(["i", "ii", "iii"]);
    expect(sample("ROMAN", 1999, 1)).toEqual(["MCMXCIX"]);
    expect(sample("letters", 25, 4)).toEqual(["y", "z", "aa", "bb"]);
    expect(sample("letters", 52, 2)).toEqual(["zz", "aaa"]);
    expect(sample("decimal", 5, 2, "A-")).toEqual(["A-5", "A-6"]);
    expect(sample("none", 1, 2, "Cover")).toEqual(["Cover", "Cover"]);
  });
});

describe("header and footer preview", () => {
  const spec: HeaderFooter = {
    slots: { headerLeft: "<<file>>, <<date>>", footerCenter: "<<n>> of <<N>>", footerRight: "<<bates>>" },
    font: "sans",
    size: 10,
    color: [0, 0, 0],
    margins: { left: 36, top: 36, right: 36, bottom: 36 },
    range: { from: 2, to: 9, subset: "all" },
    startNumber: 1,
    dateText: "Dec 22, 2026",
    fileName: "<<n>>.pdf",
    bates: { prefix: "AB", suffix: "-X", start: 7, digits: 4 },
  };

  it("expands the six texts, once", () => {
    expect(previewText(spec, 3, 12)).toEqual({
      headerLeft: "<<n>>.pdf, Dec 22, 2026",
      headerCenter: "",
      headerRight: "",
      footerLeft: "",
      footerCenter: "2 of 12",
      footerRight: "AB0008-X",
    });
  });

  it("counts Bates numbers over the stamped pages only", () => {
    const odd = { ...spec, range: { from: 0, to: 9, subset: "odd" as const } };
    expect(previewText(odd, 4, 12)).toMatchObject({ footerCenter: "5 of 12", footerRight: "AB0009-X" });
  });

  it("agrees with the engine's expansion", () => {
    const engine = expandSlot("<<n>>/<<N>> <<bates>> <<file>>", {
      n: 2,
      N: 12,
      date: spec.dateText,
      file: spec.fileName,
      bates: batesNumber(spec.bates!, 1),
    });
    const slots = { headerLeft: "<<n>>/<<N>> <<bates>> <<file>>" };
    expect(previewText({ ...spec, slots }, 3, 12).headerLeft).toBe(engine);
  });

  it("is empty outside the range", () => {
    expect(Object.values(previewText(spec, 0, 12)).join("")).toBe("");
    expect(previewText({ ...spec, range: { from: 0, to: 9, subset: "odd" } }, 1, 12).footerCenter).toBe("");
    expect(previewText({ ...spec, range: { from: 0, to: 9, subset: "odd" } }, 2, 12).footerCenter).toBe("3 of 12");
  });
});

describe("watermark placement", () => {
  it("puts the middle on the named edge or centre, then moves it", () => {
    const page = { width: 200, height: 400 };
    expect(watermarkCenter({ x: "center", y: "center", dx: 0, dy: 0 }, page)).toEqual({ x: 100, y: 200 });
    expect(watermarkCenter({ x: "left", y: "bottom", dx: 5, dy: -5 }, page)).toEqual({ x: 55, y: 295 });
  });
});
