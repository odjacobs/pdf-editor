import { describe, expect, it } from "vitest";
import type { FieldProposal, FormField } from "../src/engine/form-types";
import {
  checkFormula,
  checkName,
  confidenceLevel,
  defaultsFor,
  diffProps,
  escapeFieldName,
  formatPattern,
  propErrors,
  settle,
  summarizeProposals,
  tabsFor,
  withDefaults,
} from "../src/components/forms/props";

const field = (type: FormField["type"], more: Partial<FormField> = {}): FormField =>
  withDefaults({
    ...defaultsFor(type),
    id: 1,
    type,
    name: "Total",
    bounds: [0, 0, 10, 10],
    tabIndex: 0,
    value: "",
    on: false,
    ...more,
  } as FormField);

const others = [
  { name: "Total", type: "text" as const },
  { name: "Price", type: "text" as const },
  { name: "Agree", type: "checkbox" as const },
];

describe("names", () => {
  it("must be filled in, with no empty parts", () => {
    for (const name of ["", "  ", ".a", "a.", "a..b"]) expect(checkName(name, "text", "Total", others).error).toBeTruthy();
    expect(checkName("address.city", "text", "Total", others)).toEqual({});
  });

  it("warns of a shared value and refuses another type", () => {
    expect(checkName("Price", "text", "Total", others).warning).toContain("share one value");
    expect(checkName("Agree", "text", "Total", others).error).toBe("A check box already has this name.");
    expect(checkName("Total", "text", "Total", others)).toEqual({});
  });
});

describe("formulas", () => {
  it("escapes what is not a letter, digit or underscore", () => {
    expect(escapeFieldName("Tax_Rate2")).toBe("Tax_Rate2");
    expect(escapeFieldName("Unit price.net")).toBe("Unit\\ price\\.net");
    expect(escapeFieldName("12")).toBe("\\12");
  });

  it("finds the names, reading numbers as numbers", () => {
    const names = ["Price", "Unit price", "12", "2nd"];
    const formula = `(Price * ${escapeFieldName("Unit price")}) * (1.5 + .5) - \\12 / 2nd + 3`;
    expect(checkFormula(formula, names)).toEqual({ fields: names, problems: [] });
  });

  it("says what is wrong", () => {
    const problems = (text: string) => checkFormula(text, ["a", "b"]).problems;
    expect(problems("(a + b")).toEqual(['A "(" has no ")" after it.']);
    expect(problems("a) + b")).toEqual(['A ")" has no "(" before it.']);
    expect(problems("a + c")).toEqual(['There is no field with the name "c".']);
    expect(problems("a ^ b")[0]).toContain('"^"');
    expect(problems("a\\")[0]).toContain("backslash");
  });
});

describe("changes", () => {
  it("gives only what differs, comparing deeply", () => {
    const before = field("text", { textColor: [0, 0, 0], format: { kind: "percent", decimals: 1, separators: "plain-dot" } });
    const same = { ...before, textColor: [0, 0, 0] as const, format: { kind: "percent", decimals: 1, separators: "plain-dot" } as const };
    expect(diffProps(before, { ...same, textColor: [0, 0, 0] })).toEqual({});
    expect(diffProps(before, { ...before, required: true, borderColor: [1, 0, 0] })).toEqual({
      required: true,
      borderColor: [1, 0, 0],
    });
  });

  it("drops what no longer applies", () => {
    const ranged = field("text", {
      format: { kind: "number", decimals: 2, separators: "comma-dot", currency: "", currencyFirst: true, negative: "minus" },
      validation: { kind: "range", min: 0, max: 5 },
    });
    expect(settle(ranged, { ...ranged, format: { kind: "none" } }).validation).toEqual({ kind: "none" });
    const combed = field("text", { maxLength: 4, comb: true });
    expect(settle(combed, { ...combed, multiline: true }).comb).toBe(false);
    const button = field("button");
    expect(settle(button, { ...button, action: { kind: "uri", uri: "example.com" } }).action).toEqual({
      kind: "uri",
      uri: "https://example.com",
    });
  });

  it("blocks only on what was changed", () => {
    const odd = field("text", { textSize: 1 });
    expect(propErrors(odd, { ...odd, tooltip: "x" }, others)).toEqual({});
    expect(propErrors(odd, { ...odd, textSize: 200, maxLength: NaN }, others)).toHaveProperty("textSize");
    expect(propErrors(odd, { ...odd, calculation: { kind: "simple", op: "SUM", fields: [] } }, others)).toHaveProperty("calculation");
    const number = field("text", {
      format: { kind: "number", decimals: 0, separators: "comma-dot", currency: "", currencyFirst: true, negative: "minus" },
    });
    expect(propErrors(number, { ...number, validation: { kind: "range", min: 2, max: 1 } }, others)).toHaveProperty("validation");
  });

  it("shows the tabs that apply", () => {
    expect(tabsFor("text")).toHaveLength(6);
    expect(tabsFor("combo").map((t) => t.id)).toEqual(["general", "appearance", "options", "format"]);
    expect(tabsFor("signature")).toHaveLength(3);
  });
});

describe("date and time examples", () => {
  const date = new Date(2026, 0, 5, 15, 4, 9);
  it("prints every letter", () => {
    expect(formatPattern(date, "d dd ddd dddd")).toBe("5 05 Mon Monday");
    expect(formatPattern(date, "m mm mmm mmmm yy yyyy")).toBe("1 01 Jan January 26 2026");
    expect(formatPattern(date, "h:MM:ss tt")).toBe("3:04:09 pm");
    expect(formatPattern(date, "HH H M s t")).toBe("15 15 4 9 p");
  });
  it("keeps a letter after a backslash, and midnight as 12", () => {
    expect(formatPattern(date, "\\d d")).toBe("d 5");
    expect(formatPattern(new Date(2026, 0, 5), "h tt")).toBe("12 am");
  });
});

describe("found fields", () => {
  const item = (type: FieldProposal["type"]): FieldProposal => ({ type, bounds: [0, 0, 1, 1], confidence: 1, why: "a line" });
  it("counts by type and page", () => {
    expect(
      summarizeProposals([
        { page: 0, items: [item("text"), item("text"), item("checkbox")] },
        { page: 2, items: [item("signature")] },
      ]),
    ).toBe("2 text fields, 1 check box, 1 signature on 2 pages");
    expect(summarizeProposals([])).toBe("The program found no places for fields.");
  });
  it("sorts confidence into three levels", () => {
    expect([0.1, 0.5, 0.8].map(confidenceLevel)).toEqual(["Low", "Medium", "High"]);
  });
});
