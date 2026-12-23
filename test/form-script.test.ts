import { describe, expect, it } from "vitest";
import {
  checkValue,
  cycles,
  evaluate,
  fieldReference,
  fieldsUsed,
  formatValue,
  makeNumber,
  order,
  parseFormula,
  readScripts,
  writeScripts,
} from "../src/engine/form-script";
import type { FieldCalculation, FieldFormat, FieldValidation, NumberSeparators } from "../src/engine/form-types";

const NONE = { format: { kind: "none" }, validation: { kind: "none" }, calculation: { kind: "none" } };
const format = (script: string, keystroke?: string) => readScripts({ format: script, keystroke }).format;
const validation = (script: string) => readScripts({ validate: script }).validation;
const calculation = (script: string) => readScripts({ calculate: script }).calculation;

const number = (over: Partial<Extract<FieldFormat, { kind: "number" }>> = {}): FieldFormat => ({
  kind: "number",
  decimals: 2,
  separators: "comma-dot",
  currency: "",
  currencyFirst: true,
  negative: "minus",
  ...over,
});
const text = (f: FieldFormat, value: string) => formatValue(f, value).text;

describe("reading Acrobat's scripts", () => {
  it("reads nothing as none", () => {
    expect(readScripts({})).toEqual(NONE);
    expect(readScripts({ keystroke: "", format: "  ", validate: "\n", calculate: "" })).toEqual(NONE);
  });

  it("reads number formats", () => {
    expect(format('AFNumber_Format(2, 0, 0, 0, "$", true);', 'AFNumber_Keystroke(2, 0, 0, 0, "$", true);')).toEqual(number({ currency: "$" }));
    expect(format('AFNumber_Format(0, 1, 1, 0, "", true);')).toEqual(number({ decimals: 0, separators: "plain-dot", negative: "red" }));
    expect(format('AFNumber_Format(3, 2, 2, 0, " kg", false);')).toEqual(
      number({ decimals: 3, separators: "dot-comma", negative: "brackets", currency: " kg", currencyFirst: false }),
    );
    expect(format('AFNumber_Format(1, 3, 3, 0, "\\u20ac", true);')).toEqual(
      number({ decimals: 1, separators: "plain-comma", negative: "red-brackets", currency: "€" }),
    );
    expect(format('AFNumber_Format(2, 4, 0, 0, "CHF ", true);')).toEqual(number({ separators: "apostrophe-dot", currency: "CHF " }));
  });

  it("tolerates spacing, semicolons, either quote and escapes", () => {
    const want = number({ currency: "$" });
    expect(format('AFNumber_Format(2,0,0,0,"$",true)')).toEqual(want);
    expect(format("  AFNumber_Format ( 2 , 0 ,\n\t0 , 0 , '$' , true ) ;;\r\n")).toEqual(want);
    expect(format(";AFNumber_Format(2, 0, 0, 0, '\\x24', true);")).toEqual(want);
    expect(format('AFNumber_Format(2.0, 0, 0, 0, "\\u0024", 1);')).toEqual(want);
    expect(format('AFNumber_Format(+2, 0, 0, 0, "\\u{24}", true);')).toEqual(want);
    expect(format('AFNumber_Format(2, 0, 0, 0, "a\\"b\\\\c\\\'d\\n\\t", false);')).toEqual(number({ currency: "a\"b\\c'd\n\t", currencyFirst: false }));
    expect(format("AFDate_FormatEx('d \"de\" mmmm');")).toEqual({ kind: "date", pattern: 'd "de" mmmm' });
  });

  it("reads percent, date, time and special formats", () => {
    expect(format("AFPercent_Format(2, 0);", "AFPercent_Keystroke(2, 0);")).toEqual({ kind: "percent", decimals: 2, separators: "comma-dot" });
    expect(format("AFPercent_Format(0, 2, false);")).toEqual({ kind: "percent", decimals: 0, separators: "dot-comma" });
    expect(format('AFDate_FormatEx("yyyy-mm-dd");', 'AFDate_KeystrokeEx("yyyy-mm-dd");')).toEqual({ kind: "date", pattern: "yyyy-mm-dd" });
    expect(format("AFDate_Format(2);")).toEqual({ kind: "date", pattern: "mm/dd/yy" });
    expect(format("AFDate_Format(11);")).toEqual({ kind: "date", pattern: "mmmm d, yyyy" });
    expect(format("AFTime_Format(0);", "AFTime_Keystroke(0);")).toEqual({ kind: "time", pattern: "HH:MM" });
    expect(format("AFTime_Format(1);")).toEqual({ kind: "time", pattern: "h:MM tt" });
    expect(format("AFTime_Format(2);")).toEqual({ kind: "time", pattern: "HH:MM:ss" });
    expect(format("AFTime_Format(3);")).toEqual({ kind: "time", pattern: "h:MM:ss tt" });
    expect(format('AFTime_FormatEx("HH.MM");', 'AFTime_KeystrokeEx("HH.MM");')).toEqual({ kind: "time", pattern: "HH.MM" });
    expect(format("AFSpecial_Format(0);", "AFSpecial_Keystroke(0);")).toEqual({ kind: "special", what: "zip" });
    expect(format("AFSpecial_Format(1);")).toEqual({ kind: "special", what: "zip4" });
    expect(format("AFSpecial_Format(2);")).toEqual({ kind: "special", what: "phone" });
    expect(format("AFSpecial_Format(3);")).toEqual({ kind: "special", what: "ssn" });
  });

  it("goes by the keystroke script only when there is no format script", () => {
    expect(readScripts({ keystroke: "AFSpecial_Keystroke(2);" }).format).toEqual({ kind: "special", what: "phone" });
    expect(readScripts({ keystroke: 'AFNumber_Keystroke(2, 0, 0, 0, "", true);' }).format).toEqual(number());
    expect(readScripts({ keystroke: "AFSpecial_Format(2);" }).format).toEqual({ kind: "custom", script: "AFSpecial_Format(2);" });
    expect(readScripts({ keystroke: "if (event.willCommit) x();" }).format).toEqual({ kind: "custom", script: "if (event.willCommit) x();" });
    expect(readScripts({ format: "AFSpecial_Format(3);", keystroke: "anything()" }).format).toEqual({ kind: "special", what: "ssn" });
  });

  it("reads range validation", () => {
    expect(validation("AFRange_Validate(true, 0, true, 100);")).toEqual({ kind: "range", min: 0, max: 100 });
    expect(validation("AFRange_Validate(true, -5.5, false, 0);")).toEqual({ kind: "range", min: -5.5, max: null });
    expect(validation("AFRange_Validate(false, 0, true, 1e3);")).toEqual({ kind: "range", min: null, max: 1000 });
    expect(validation("AFRange_Validate(false, 0, false, 0)")).toEqual({ kind: "range", min: null, max: null });
    expect(validation("AFRange_Validate(true, .5, true, 1.);")).toEqual({ kind: "range", min: 0.5, max: 1 });
  });

  it("reads simple calculations", () => {
    expect(calculation('AFSimple_Calculate("SUM", new Array ("a", "b"));')).toEqual({ kind: "simple", op: "SUM", fields: ["a", "b"] });
    expect(calculation("AFSimple_Calculate('PRD', new Array('price', 'order.quantity'))")).toEqual({ kind: "simple", op: "PRD", fields: ["price", "order.quantity"] });
    expect(calculation('AFSimple_Calculate("AVG", "a, b,c");')).toEqual({ kind: "simple", op: "AVG", fields: ["a", "b", "c"] });
    expect(calculation('AFSimple_Calculate("MIN", ["a"]);')).toEqual({ kind: "simple", op: "MIN", fields: ["a"] });
    expect(calculation('AFSimple_Calculate("MAX", new Array ());')).toEqual({ kind: "simple", op: "MAX", fields: [] });
    expect(calculation('AFSimple_Calculate("SUM", new Array ("a b", "c\\"d"));')).toEqual({ kind: "simple", op: "SUM", fields: ["a b", 'c"d'] });
  });

  it("reads the formula of simplified field notation from its comment", () => {
    const get = (name: string) => 'AFMakeNumber(getField("' + name + '").value)';
    // As Acrobat wrote them, from scripts people have posted.
    expect(calculation("/** BVCALC Expense1/Expense2*Expense3 EVCALC **/event.value=" + get("Expense1") + "/" + get("Expense2") + "*" + get("Expense3"))).toEqual({
      kind: "formula",
      formula: "Expense1/Expense2*Expense3",
    });
    expect(calculation("/** BVCALC (1-Discount)*Average EVCALC **/\nevent.value=(1-" + get("Discount") + ")*" + get("Average"))).toEqual({
      kind: "formula",
      formula: "(1-Discount)*Average",
    });
    expect(calculation("/** BVCALC N\\.0501+N\\.0505-N\\.0513 EVCALC **/\r\nevent.value=" + get("N.0501") + "+" + get("N.0505") + "-" + get("N.0513") + ";")).toEqual({
      kind: "formula",
      formula: "N\\.0501+N\\.0505-N\\.0513",
    });
    // Spacing, this., and brackets that change nothing do not matter.
    expect(calculation("  /** BVCALC a + b EVCALC **/  event.value = ( AFMakeNumber(this.getField('a').value) + " + get("b") + " ) ;")).toEqual({ kind: "formula", formula: "a + b" });
  });

  it("does not take a formula's word for it when the code does something else", () => {
    const get = (name: string) => 'AFMakeNumber(getField("' + name + '").value)';
    const custom = (script: string) => expect(calculation(script)).toEqual({ kind: "custom", script });
    custom("/** BVCALC a + b EVCALC **/ event.value=" + get("a") + "*" + get("b"));
    custom("/** BVCALC a + b EVCALC **/ event.value=" + get("a") + "+" + get("c"));
    custom("/** BVCALC a + b EVCALC **/ event.value=" + get("a") + "+" + get("b") + "; app.alert(1)");
    custom("/** BVCALC a + b EVCALC **/ app.launchURL('http://example.com')");
    custom("/** BVCALC a + b EVCALC **/");
    custom("/** BVCALC a + EVCALC **/ event.value=" + get("a"));
    custom("/** BVCALC a * (b + c) EVCALC **/ event.value=" + get("a") + "*" + get("b") + "+" + get("c"));
    custom("/** BVCALCa EVCALC **/ event.value=" + get("a"));
    custom("/* BVCALC a EVCALC */ event.value=" + get("a"));
  });

  it("keeps anything else as custom, unchanged", () => {
    const customs = [
      'AFNumber_Format(2, 0, 0, 0, "$", true); app.alert("x");',
      'AFNumber_Format(2, 0, 0, 0, "$");',
      'AFNumber_Format(2, 0, 0, 0, "$", true, 1);',
      'AFNumber_Format(2, 9, 0, 0, "", true);',
      'AFNumber_Format(2, 0, 4, 0, "", true);',
      'AFNumber_Format(-1, 0, 0, 0, "", true);',
      'AFNumber_Format(1.5, 0, 0, 0, "", true);',
      'AFNumber_Format("2", 0, 0, 0, "", true);',
      'AFNumber_Format(2, 0, 0, 0, cur, true);',
      'AFNumber_Format(2, 0, 0, 0, "$", true',
      'AFNumber_Format(2, 0, 0, 0, "$, true);',
      'AFNumber_Format(2, 0, 0, 0, "$" + x, true);',
      'AFNumber_Format(2, 0, 0, 0, "$", true) // a remark',
      '/* a remark */ AFNumber_Format(2, 0, 0, 0, "$", true)',
      'AFNumber_Keystroke(2, 0, 0, 0, "$", true);',
      "AFPercent_Format(2);",
      "AFPercent_Format(2, 0, true);",
      'AFDate_FormatEx("");',
      "AFDate_FormatEx(2);",
      "AFDate_Format(14);",
      "AFTime_Format(4);",
      "AFSpecial_Format(4);",
      "AFSpecial_Format(0)(1);",
      'event.value = util.printf("%.2f", event.value);',
      'eval("AFSpecial_Format(0)")',
      "afspecial_format(0);",
      "AFSpecial_Format(0x0);",
      "AFSpecial_Format(0",
      "AFSpecial_Format[0];",
      "x.AFSpecial_Format(0);",
    ];
    for (const script of customs) expect(format(script), script).toEqual({ kind: "custom", script });
    for (const script of ["AFRange_Validate(true, 0, true);", 'AFRange_Validate("true", 0, true, 1);', "AFRange_Validate(true, 0, true, x);", "if (event.value > 5) event.rc = false;"]) {
      expect(validation(script), script).toEqual({ kind: "custom", script });
    }
    for (const script of ['AFSimple_Calculate("SUB", new Array ("a"));', 'AFSimple_Calculate("SUM", new Array ("a", 1));', 'AFSimple_Calculate("SUM");', 'AFSimple_Calculate("SUM", new Object ("a"));', "event.value = 1;"]) {
      expect(calculation(script), script).toEqual({ kind: "custom", script });
    }
    // Far longer than anything Acrobat writes: not even looked at.
    const long = "AFSpecial_Format(0);" + " ".repeat(300_000);
    expect(format(long)).toEqual({ kind: "custom", script: long });
  });
});

describe("writing Acrobat's scripts", () => {
  it("writes each format with its keystroke twin", () => {
    expect(writeScripts({ format: number({ currency: "$" }) })).toEqual({
      format: 'AFNumber_Format(2, 0, 0, 0, "$", true);',
      keystroke: 'AFNumber_Keystroke(2, 0, 0, 0, "$", true);',
    });
    expect(writeScripts({ format: number({ decimals: 0, separators: "apostrophe-dot", negative: "red-brackets", currency: " €", currencyFirst: false }) }).format).toBe(
      'AFNumber_Format(0, 4, 3, 0, " \\u20ac", false);',
    );
    expect(writeScripts({ format: { kind: "percent", decimals: 1, separators: "dot-comma" } })).toEqual({ format: "AFPercent_Format(1, 2);", keystroke: "AFPercent_Keystroke(1, 2);" });
    expect(writeScripts({ format: { kind: "date", pattern: "yyyy-mm-dd" } })).toEqual({ format: 'AFDate_FormatEx("yyyy-mm-dd");', keystroke: 'AFDate_KeystrokeEx("yyyy-mm-dd");' });
    expect(writeScripts({ format: { kind: "time", pattern: "HH:MM" } })).toEqual({ format: "AFTime_Format(0);", keystroke: "AFTime_Keystroke(0);" });
    expect(writeScripts({ format: { kind: "time", pattern: "h:MM:ss tt" } })).toEqual({ format: "AFTime_Format(3);", keystroke: "AFTime_Keystroke(3);" });
    expect(writeScripts({ format: { kind: "time", pattern: "HH 'h' MM" } })).toEqual({ format: "AFTime_FormatEx(\"HH 'h' MM\");", keystroke: "AFTime_KeystrokeEx(\"HH 'h' MM\");" });
    expect(writeScripts({ format: { kind: "special", what: "ssn" } })).toEqual({ format: "AFSpecial_Format(3);", keystroke: "AFSpecial_Keystroke(3);" });
  });

  it("writes validation and calculation", () => {
    expect(writeScripts({ validation: { kind: "range", min: 0, max: 100 } })).toEqual({ validate: "AFRange_Validate(true, 0, true, 100);" });
    expect(writeScripts({ validation: { kind: "range", min: null, max: 2.5 } })).toEqual({ validate: "AFRange_Validate(false, 0, true, 2.5);" });
    expect(writeScripts({ validation: { kind: "range", min: -1, max: null } })).toEqual({ validate: "AFRange_Validate(true, -1, false, 0);" });
    expect(writeScripts({ calculation: { kind: "simple", op: "SUM", fields: ["a", "b"] } })).toEqual({ calculate: 'AFSimple_Calculate("SUM", new Array ("a", "b"));' });
    expect(writeScripts({ calculation: { kind: "formula", formula: " (Price * Quantity) * (1 + TaxRate) " } })).toEqual({
      calculate:
        "/** BVCALC (Price * Quantity) * (1 + TaxRate) EVCALC **/\n" +
        'event.value=(AFMakeNumber(getField("Price").value)*AFMakeNumber(getField("Quantity").value))*(1+AFMakeNumber(getField("TaxRate").value))',
    });
    expect(writeScripts({ calculation: { kind: "formula", formula: "a - -Unit\\ Price" } }).calculate).toBe(
      '/** BVCALC a - -Unit\\ Price EVCALC **/\nevent.value=AFMakeNumber(getField("a").value)- -AFMakeNumber(getField("Unit Price").value)',
    );
  });

  it("removes with null, leaves alone with undefined, and passes custom scripts through", () => {
    expect(writeScripts({})).toEqual({});
    expect(writeScripts({ format: { kind: "none" } })).toEqual({ format: null, keystroke: null });
    expect(writeScripts({ validation: { kind: "none" }, calculation: { kind: "none" } })).toEqual({ validate: null, calculate: null });
    const script = "  var x = 1;\r\n// é\n";
    expect(writeScripts({ format: { kind: "custom", script }, validation: { kind: "custom", script }, calculation: { kind: "custom", script } })).toEqual({
      format: script,
      validate: script,
      calculate: script,
    });
  });

  it("refuses what would not read back", () => {
    expect(() => writeScripts({ calculation: { kind: "formula", formula: "a +" } })).toThrow();
    expect(() => writeScripts({ calculation: { kind: "formula", formula: "a EVCALC" } })).toThrow();
    expect(() => writeScripts({ format: number({ decimals: 2.5 }) })).toThrow();
    expect(() => writeScripts({ format: number({ separators: "x" as NumberSeparators }) })).toThrow();
    expect(() => writeScripts({ format: { kind: "date", pattern: "" } })).toThrow();
    expect(() => writeScripts({ validation: { kind: "range", min: NaN, max: 1 } })).toThrow();
  });

  it("gives back what was written, whatever it is", () => {
    // A small generator of pseudo-random numbers, so that a failure can be repeated.
    let seed = 20261223;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const int = (below: number) => Math.floor(random() * below);
    const pick = <T,>(list: readonly T[]): T => list[int(list.length)];
    const letters = ["a", "B", "z", "0", "9", "_", ".", " ", '"', "'", "\\", "\n", "\t", "\r", "é", "€", "😀", "$", "(", ")", ",", ";", "/", "*", "-", "\0", "\x7f"];
    const string = (least = 0) => Array.from({ length: least + int(8) }, () => pick(letters)).join("");
    const num = () => pick([0, 1, -1, 100, 2.5, -0.001, 1e21, 1e-7, 123456789.125, -42])  * (int(2) ? 1 : int(1000) / 7);
    const formula = (depth: number): string => {
      const space = () => pick(["", " ", "  "]);
      const kind = depth > 3 ? int(2) : int(6);
      if (kind === 0) return pick(["0", "7", "42", "1.5", ".5", "2.50", "100"]);
      if (kind === 1) return fieldReference(pick(["a", "Price", "order.total", "Unit Price", "x_1", "9lives", "7", "naïve", "a+b", "back\\slash", 'say "hi"']));
      if (kind === 2) return "(" + space() + formula(depth + 1) + space() + ")";
      if (kind === 3) return "-" + space() + formula(depth + 1);
      return formula(depth + 1) + space() + pick(["+", "-", "*", "/"]) + space() + formula(depth + 1);
    };
    const formats = (): FieldFormat =>
      pick<() => FieldFormat>([
        () => ({ kind: "none" }),
        () => ({ kind: "number", decimals: int(11), separators: pick(["comma-dot", "plain-dot", "dot-comma", "plain-comma", "apostrophe-dot"]), currency: string(), currencyFirst: int(2) === 0, negative: pick(["minus", "red", "brackets", "red-brackets"]) }),
        () => ({ kind: "percent", decimals: int(11), separators: pick(["comma-dot", "plain-dot", "dot-comma", "plain-comma", "apostrophe-dot"]) }),
        () => ({ kind: "date", pattern: string(1) }),
        () => ({ kind: "time", pattern: pick(["HH:MM", "h:MM tt", "HH:MM:ss", "h:MM:ss tt", string(1)]) }),
        () => ({ kind: "special", what: pick(["zip", "zip4", "phone", "ssn"]) }),
        () => ({ kind: "custom", script: "var x = " + string() + ";" }),
      ])();
    const validations = (): FieldValidation =>
      pick<() => FieldValidation>([
        () => ({ kind: "none" }),
        () => ({ kind: "range", min: int(3) ? num() : null, max: int(3) ? num() : null }),
        () => ({ kind: "custom", script: "if (" + string() + ") event.rc = false;" }),
      ])();
    const calculations = (): FieldCalculation =>
      pick<() => FieldCalculation>([
        () => ({ kind: "none" }),
        () => ({ kind: "simple", op: pick(["SUM", "PRD", "AVG", "MIN", "MAX"]), fields: Array.from({ length: int(5) }, () => string()) }),
        () => ({ kind: "formula", formula: formula(0) }),
        () => ({ kind: "custom", script: "event.value = " + string() + ";" }),
      ])();
    for (let i = 0; i < 3000; i++) {
      const spec = { format: formats(), validation: validations(), calculation: calculations() };
      const written = writeScripts(spec);
      const back = readScripts({
        keystroke: written.keystroke ?? undefined,
        format: written.format ?? undefined,
        validate: written.validate ?? undefined,
        calculate: written.calculate ?? undefined,
      });
      expect(back, JSON.stringify(spec) + " written as " + JSON.stringify(written)).toEqual(spec);
      // What is written is plain ASCII, as Acrobat's own scripts are, unless the script is custom.
      for (const [key, script] of Object.entries(written)) {
        const custom = (key === "format" && spec.format.kind === "custom") || (key === "validate" && spec.validation.kind === "custom") || (key === "calculate" && (spec.calculation.kind === "custom" || spec.calculation.kind === "formula"));
        if (script && !custom) expect(/^[\x20-\x7e]*$/.test(script), script).toBe(true);
      }
    }
  });
});

describe("showing numbers", () => {
  it("shows empty for empty, and nothing for what is not a number", () => {
    expect(formatValue(number(), "")).toEqual({ text: "" });
    expect(formatValue(number(), "   ")).toEqual({ text: "" });
    expect(formatValue(number(), "abc")).toEqual({ text: "" });
    expect(formatValue(number(), "1.2.3")).toEqual({ text: "" });
    expect(formatValue(number(), "1e5")).toEqual({ text: "" });
    expect(formatValue({ kind: "percent", decimals: 0, separators: "comma-dot" }, "")).toEqual({ text: "" });
  });

  it("rounds a half away from zero, on the digits typed", () => {
    const table: [string, number, string][] = [
      ["1234.5", 2, "1,234.50"],
      ["1.005", 2, "1.01"],
      ["1.004999", 2, "1.00"],
      ["2.5", 0, "3"],
      ["3.5", 0, "4"],
      ["-2.5", 0, "-3"],
      ["0.5", 0, "1"],
      ["0.49", 0, "0"],
      ["1.45", 1, "1.5"],
      ["8.345", 2, "8.35"],
      ["1.255", 2, "1.26"],
      ["999.995", 2, "1,000.00"],
      ["999999.999", 2, "1,000,000.00"],
      ["0.0049", 2, "0.00"],
      ["-0.001", 2, "0.00"],
      ["-0.005", 2, "-0.01"],
      ["1234.4", 0, "1,234"],
      ["5", 3, "5.000"],
      [".5", 2, "0.50"],
      ["5.", 1, "5.0"],
      ["+5", 2, "5.00"],
      ["007", 0, "7"],
      ["1,5", 2, "1.50"],
      [" 12 ", 1, "12.0"],
      ["123456789012345678901234567890.125", 2, "123,456,789,012,345,678,901,234,567,890.13"],
      ["0.1234567891", 10, "0.1234567891"],
    ];
    for (const [typed, decimals, shown] of table) expect(text(number({ decimals }), typed), typed).toBe(shown);
  });

  it("punctuates in each of the five styles", () => {
    const table: [NumberSeparators, string][] = [
      ["comma-dot", "1,234,567.89"],
      ["plain-dot", "1234567.89"],
      ["dot-comma", "1.234.567,89"],
      ["plain-comma", "1234567,89"],
      ["apostrophe-dot", "1'234'567.89"],
    ];
    for (const [separators, shown] of table) expect(text(number({ separators }), "1234567.891")).toBe(shown);
    expect(text(number({ separators: "dot-comma" }), "999")).toBe("999,00");
    expect(text(number({ separators: "comma-dot" }), "1000")).toBe("1,000.00");
    expect(text(number({ separators: "comma-dot", decimals: 0 }), "100")).toBe("100");
  });

  it("puts the currency before or after, and shows negatives in the four styles", () => {
    const dollars = (negative: "minus" | "red" | "brackets" | "red-brackets") => formatValue(number({ currency: "$", negative }), "-1234.5");
    expect(formatValue(number({ currency: "$" }), "1234.5")).toEqual({ text: "$1,234.50" });
    expect(formatValue(number({ currency: " kg", currencyFirst: false }), "1234.5")).toEqual({ text: "1,234.50 kg" });
    expect(dollars("minus")).toEqual({ text: "-$1,234.50" });
    expect(dollars("red")).toEqual({ text: "$1,234.50", red: true });
    expect(dollars("brackets")).toEqual({ text: "($1,234.50)" });
    expect(dollars("red-brackets")).toEqual({ text: "($1,234.50)", red: true });
    expect(formatValue(number({ currency: " €", currencyFirst: false, negative: "minus", separators: "dot-comma" }), "-1234,5")).toEqual({ text: "-1.234,50 €" });
    expect(formatValue(number({ currency: " €", currencyFirst: false, negative: "red-brackets" }), "-3")).toEqual({ text: "(3.00 €)", red: true });
    // Not negative once rounded: no sign, no brackets, no red.
    expect(formatValue(number({ negative: "red-brackets" }), "-0.004")).toEqual({ text: "0.00" });
    expect(formatValue(number({ negative: "red" }), "5")).toEqual({ text: "5.00" });
    expect(formatValue(number({ negative: "red" }), "0")).toEqual({ text: "0.00" });
  });

  it("shows percentages", () => {
    const percent = (decimals: number, value: string) => text({ kind: "percent", decimals, separators: "comma-dot" }, value);
    expect(percent(0, "0.07")).toBe("7%");
    expect(percent(1, "0.125")).toBe("12.5%");
    expect(percent(2, "0.12345")).toBe("12.35%");
    expect(percent(0, "-0.5")).toBe("-50%");
    expect(percent(0, "12")).toBe("1,200%");
    expect(percent(0, "0.005")).toBe("1%");
    expect(percent(0, "0.0049")).toBe("0%");
    expect(percent(0, "-0.0049")).toBe("0%");
    expect(percent(2, "1")).toBe("100.00%");
    expect(percent(2, ".5")).toBe("50.00%");
    expect(percent(3, "0.29")).toBe("29.000%");
    expect(text({ kind: "percent", decimals: 1, separators: "dot-comma" }, "12.3456")).toBe("1.234,6%");
  });

  it("leaves a value alone when there is no format, or one it does not know", () => {
    expect(formatValue({ kind: "none" }, " 12 ")).toEqual({ text: " 12 " });
    expect(formatValue({ kind: "none" }, "")).toEqual({ text: "" });
    expect(formatValue({ kind: "custom", script: "event.value = 'pwned'" }, "12")).toEqual({ text: "12" });
  });
});

describe("showing dates and times", () => {
  const date = (pattern: string, value: string) => text({ kind: "date", pattern }, value);
  const time = (pattern: string, value: string) => text({ kind: "time", pattern }, value);

  it("shows every letter of a pattern", () => {
    const stamp = "2026-01-05 07:08:09";
    const table: [string, string][] = [
      ["d", "5"], ["dd", "05"], ["ddd", "Mon"], ["dddd", "Monday"],
      ["m", "1"], ["mm", "01"], ["mmm", "Jan"], ["mmmm", "January"],
      ["yy", "26"], ["yyyy", "2026"],
      ["h", "7"], ["hh", "07"], ["H", "7"], ["HH", "07"], ["M", "8"], ["MM", "08"], ["s", "9"], ["ss", "09"], ["t", "a"], ["tt", "am"],
      ["yyyy-mm-dd HH:MM:ss", "2026-01-05 07:08:09"],
      ["dddd, mmmm d, yyyy", "Monday, January 5, 2026"],
      ["'Day' d 'of' mmmm", "Day 5 of January"],
      ["\\d\\a\\y d", "day 5"],
      ["d.m.yy", "5.1.26"],
      ["mmmmm", "January1"],
      ["yyy", "26y"],
    ];
    for (const [pattern, shown] of table) expect(date(pattern, stamp), pattern).toBe(shown);
    expect(date("h:MM tt", "2026-01-05 19:08")).toBe("7:08 pm");
    expect(date("hh t", "2026-01-05 00:08")).toBe("12 a");
    expect(date("h tt", "2026-01-05 12:00")).toBe("12 pm");
  });

  it("reads what is typed in the field's own pattern first", () => {
    expect(date("dd/mm/yyyy", "03/04/2026")).toBe("03/04/2026");
    expect(date("mm/dd/yyyy", "03/04/2026")).toBe("03/04/2026");
    expect(date("d mmm yyyy", "3/4/2026")).toBe("3 Apr 2026");
    expect(date("mmm d, yyyy", "3/4/2026")).toBe("Mar 4, 2026");
    expect(date("mmm d, yyyy", "dec 23, 2026")).toBe("Dec 23, 2026");
    expect(date("yy-mm-dd", "26-12-23")).toBe("26-12-23");
    expect(date("yyyymmdd", "20261223")).toBe("20261223");
    expect(date("ddmmyy", "231226")).toBe("231226");
    expect(date("m/d", "12/23")).toBe("12/23");
    expect(date("d/m", "23/12")).toBe("23/12");
    expect(date("mm/yy", "12/26")).toBe("12/26");
    expect(date("mmm-yy", "Dec-26")).toBe("Dec-26");
    expect(date("dddd d mmmm yyyy", "Wednesday 23 December 2026")).toBe("Wednesday 23 December 2026");
    expect(date("m/d/yy h:MM tt", "12/23/26 2:05 pm")).toBe("12/23/26 2:05 pm");
    expect(date("dd/mm/yyyy", " 3 / 4 / 2026 ")).toBe("03/04/2026");
  });

  it("reads common other ways of typing a date", () => {
    for (const typed of ["2026-12-23", "23 Dec 2026", "23 December 2026", "December 23, 2026", "Dec. 23 2026", "Wed, 23 Dec 2026", "23-dec-26", "20261223", "2026/12/23", "2026-12-23T14:30", "23.12.2026"]) {
      expect(date("yyyy-mm-dd", typed), typed).toBe("2026-12-23");
      expect(date("d mmm yyyy", typed), typed).toBe("23 Dec 2026");
    }
    expect(date("dddd, mmmm d, yyyy", "2026-12-23")).toBe("Wednesday, December 23, 2026");
    expect(date("yyyy-mm-dd", "12/23/2026")).toBe("2026-12-23");
    expect(date("yyyy-mm-dd", "23/12/2026")).toBe("2026-12-23");
    expect(date("mm/dd/yyyy", "23/12/2026")).toBe("12/23/2026");
    expect(date("dd/mm/yyyy", "12/23/2026")).toBe("23/12/2026");
    // Where both orders are dates, the pattern's order decides.
    expect(date("mm/dd/yyyy", "3-4-26")).toBe("03/04/2026");
    expect(date("dd/mm/yyyy", "3-4-26")).toBe("03/04/2026");
    expect(date("d mmmm yyyy", "3/4/26")).toBe("3 April 2026");
    expect(date("mmmm d, yyyy", "3/4/26")).toBe("March 4, 2026");
    expect(date("yy-mm-dd", "26/12/23")).toBe("26-12-23");
    expect(date("mmm-yy", "Dec 2026")).toBe("Dec-26");
    expect(date("mmm-yy", "December 26")).toBe("Dec-26");
    expect(date("mm/yy", "2026-12")).toBe("12/26");
    expect(date("d-mmm", "23 December")).toBe("23-Dec");
    expect(date("d-mmm", "12/23")).toBe("23-Dec");
    expect(date("m/d/yy HH:MM", "2026-12-23 14:05")).toBe("12/23/26 14:05");
    expect(date("m/d/yy h:MM tt", "23 Dec 2026 2:05pm")).toBe("12/23/26 2:05 pm");
    expect(date("m/d/yy h:MM tt", "Dec 23, 2026 9 am")).toBe("12/23/26 9:00 am");
    expect(date("m/d/yy h:MM tt", "2026-12-23")).toBe("12/23/26 12:00 am");
  });

  it("takes two-digit years as Acrobat does: below 50 is 20xx", () => {
    expect(date("yyyy-mm-dd", "1/2/00")).toBe("2000-01-02");
    expect(date("yyyy-mm-dd", "1/2/49")).toBe("2049-01-02");
    expect(date("yyyy-mm-dd", "1/2/50")).toBe("1950-01-02");
    expect(date("yyyy-mm-dd", "1/2/99")).toBe("1999-01-02");
    expect(date("mm/dd/yy", "01/02/49")).toBe("01/02/49");
    expect(date("yyyy", "1 Jan 50")).toBe("1950");
    expect(date("dd/mm/yyyy", "01/02/49")).toBe("01/02/2049");
  });

  it("knows the lengths of months and the leap years", () => {
    const iso = (typed: string) => date("yyyy-mm-dd", typed);
    expect(iso("2024-02-29")).toBe("2024-02-29");
    expect(iso("2000-02-29")).toBe("2000-02-29");
    expect(iso("29 Feb 2028")).toBe("2028-02-29");
    expect(iso("2026-04-30")).toBe("2026-04-30");
    expect(iso("2026-12-31")).toBe("2026-12-31");
    // Not dates: shown as typed, and refused by checkValue.
    for (const typed of ["2026-02-31", "31 February 2026", "31/02/2026", "2023-02-29", "1900-02-29", "2100-02-29", "2026-04-31", "2026-13-01", "2026-00-10", "2026-01-00", "32/01/2026", "13/13/2026", "yesterday", "12", "2026", "1/2/3/4", "1/2/123", "Dec 2026 23 5", "23 Foo 2026", "2026-12-23 25:00"]) {
      expect(iso(typed), typed).toBe(typed);
      expect(checkValue({ kind: "date", pattern: "yyyy-mm-dd" }, { kind: "none" }, typed), typed).toBe(
        "This is not a date the field can read; type it like 2026-12-23.",
      );
    }
    expect(checkValue({ kind: "date", pattern: "d mmm yyyy" }, { kind: "none" }, "31/02/2026")).toBe("This is not a date the field can read; type it like 23 Dec 2026.");
    expect(checkValue({ kind: "date", pattern: "dd/mm/yyyy" }, { kind: "none" }, "29/02/2024")).toBeNull();
    expect(checkValue({ kind: "date", pattern: "dd/mm/yyyy" }, { kind: "none" }, "29/02/2023")).not.toBeNull();
    // A pattern without a year still knows 29 February.
    expect(date("d-mmm", "29 Feb")).toBe("29-Feb");
    expect(date("d-mmm", "30 Feb")).toBe("30 Feb");
  });

  it("shows times", () => {
    expect(time("HH:MM", "14:30")).toBe("14:30");
    expect(time("HH:MM", "2:30 pm")).toBe("14:30");
    expect(time("HH:MM", "2:30PM")).toBe("14:30");
    expect(time("HH:MM", "2.30 p.m.")).toBe("14:30");
    expect(time("HH:MM", "12:15 am")).toBe("00:15");
    expect(time("HH:MM", "12:15 pm")).toBe("12:15");
    expect(time("HH:MM", "9")).toBe("09:00");
    expect(time("HH:MM", "9 pm")).toBe("21:00");
    expect(time("HH:MM", "1430")).toBe("14:30");
    expect(time("HH:MM", "930")).toBe("09:30");
    expect(time("h:MM tt", "14:30")).toBe("2:30 pm");
    expect(time("h:MM tt", "00:15")).toBe("12:15 am");
    expect(time("h:MM tt", "12:00")).toBe("12:00 pm");
    expect(time("h:MM tt", "2:30 pm")).toBe("2:30 pm");
    expect(time("HH:MM:ss", "14:30:05")).toBe("14:30:05");
    expect(time("HH:MM:ss", "14:30")).toBe("14:30:00");
    expect(time("h:MM:ss tt", "23:59:59")).toBe("11:59:59 pm");
    expect(time("HH:MM", "2026-12-23 07:05")).toBe("07:05");
    for (const typed of ["25:00", "12:60", "14:30:61", "13:00 pm", "noon", "1:2:3:4", "24:00", "12345"]) {
      expect(time("HH:MM", typed), typed).toBe(typed);
      expect(checkValue({ kind: "time", pattern: "HH:MM" }, { kind: "none" }, typed), typed).toBe("This is not a time the field can read; type it like 14:30.");
    }
    expect(checkValue({ kind: "time", pattern: "h:MM tt" }, { kind: "none" }, "x")).toBe("This is not a time the field can read; type it like 2:30 pm.");
    expect(checkValue({ kind: "time", pattern: "HH:MM" }, { kind: "none" }, "2:30 pm")).toBeNull();
  });
});

describe("special formats", () => {
  const show = (what: "zip" | "zip4" | "phone" | "ssn", value: string) => text({ kind: "special", what }, value);
  const check = (what: "zip" | "zip4" | "phone" | "ssn", value: string) => checkValue({ kind: "special", what }, { kind: "none" }, value);

  it("shows ZIP codes, phone numbers and social security numbers", () => {
    expect(show("zip", "02134")).toBe("02134");
    expect(show("zip4", "021341234")).toBe("02134-1234");
    expect(show("zip4", "02134-1234")).toBe("02134-1234");
    expect(show("phone", "5551234")).toBe("555-1234");
    expect(show("phone", "5551234567")).toBe("(555) 123-4567");
    expect(show("phone", "555.123.4567")).toBe("(555) 123-4567");
    expect(show("phone", "(555) 123-4567")).toBe("(555) 123-4567");
    expect(show("ssn", "123456789")).toBe("123-45-6789");
    expect(show("ssn", "123 45 6789")).toBe("123-45-6789");
    expect(show("zip", "")).toBe("");
  });

  it("shows what it cannot read as typed, and says what is wanted", () => {
    expect(show("zip", "1234")).toBe("1234");
    expect(show("phone", "12345678")).toBe("12345678");
    expect(show("ssn", "12345678a")).toBe("12345678a");
    expect(check("zip", "02134")).toBeNull();
    expect(check("zip", "")).toBeNull();
    expect(check("zip", "1234")).toBe("A ZIP code has 5 digits, like 12345.");
    expect(check("zip4", "02134")).toBe("A ZIP+4 code has 9 digits, like 12345-6789.");
    expect(check("phone", "555-12345")).toBe("A phone number has 7 or 10 digits, like (555) 123-4567.");
    expect(check("phone", "555-1234")).toBeNull();
    expect(check("ssn", "12345678x")).toBe("A social security number has 9 digits, like 123-45-6789.");
  });
});

describe("checking a value", () => {
  const none: FieldFormat = { kind: "none" };
  const range = (min: number | null, max: number | null): FieldValidation => ({ kind: "range", min, max });

  it("always takes an empty value", () => {
    for (const f of [none, number(), { kind: "date", pattern: "yyyy-mm-dd" }, { kind: "special", what: "zip" }] as FieldFormat[]) {
      expect(checkValue(f, range(5, 10), "")).toBeNull();
      expect(checkValue(f, range(5, 10), "  ")).toBeNull();
    }
  });

  it("keeps a number within its limits", () => {
    expect(checkValue(none, range(0, 100), "0")).toBeNull();
    expect(checkValue(none, range(0, 100), "100")).toBeNull();
    expect(checkValue(none, range(0, 100), "50,5")).toBeNull();
    expect(checkValue(none, range(0, 100), "100.01")).toBe("The value must be between 0 and 100.");
    expect(checkValue(none, range(0, 100), "-1")).toBe("The value must be between 0 and 100.");
    expect(checkValue(none, range(5, null), "4.99")).toBe("The value must be 5 or more.");
    expect(checkValue(none, range(5, null), "1000000")).toBeNull();
    expect(checkValue(none, range(null, 10), "10.5")).toBe("The value must be 10 or less.");
    expect(checkValue(none, range(null, 10), "-1000000")).toBeNull();
    expect(checkValue(none, range(null, null), "123")).toBeNull();
    expect(checkValue(none, range(-0.5, 0.5), "0.6")).toBe("The value must be between -0.5 and 0.5.");
    expect(checkValue(none, range(0, 1e21), "-1")).toBe("The value must be between 0 and 1000000000000000000000.");
    expect(checkValue(none, range(0, 100), "abc")).toBe("The value must be a number.");
    expect(checkValue(number(), range(0, 100), "101")).toBe("The value must be between 0 and 100.");
    // The limits are on the value itself, not on the percentage shown.
    expect(checkValue({ kind: "percent", decimals: 0, separators: "comma-dot" }, range(0, 1), "0.5")).toBeNull();
    expect(checkValue({ kind: "percent", decimals: 0, separators: "comma-dot" }, range(0, 1), "50")).toBe("The value must be between 0 and 1.");
  });

  it("wants a number in a number field", () => {
    expect(checkValue(number(), { kind: "none" }, "12.5")).toBeNull();
    expect(checkValue(number(), { kind: "none" }, "-12,5")).toBeNull();
    expect(checkValue(number(), { kind: "none" }, "twelve")).toBe("This field takes a number, typed like 1234.56.");
    expect(checkValue(number(), { kind: "none" }, "1,234.56")).toBe("This field takes a number, typed like 1234.56.");
    expect(checkValue({ kind: "percent", decimals: 0, separators: "comma-dot" }, { kind: "none" }, "5%")).toBe("This field takes a number, typed like 1234.56.");
  });

  it("does not judge by scripts it does not run", () => {
    expect(checkValue({ kind: "custom", script: "event.rc = false" }, { kind: "custom", script: "event.rc = false" }, "anything")).toBeNull();
    expect(checkValue(none, { kind: "none" }, "anything")).toBeNull();
  });
});

describe("formulas", () => {
  const values: Record<string, string> = { a: "1", b: "2", c: "3", Price: "19.99", Quantity: "3", "Unit Price": "2.5", "order.total": "10", "group.child": "4", empty: "", word: "abc", comma: "1,5", "2x": "7", "a+b": "100" };
  const work = (formula: string, from: Record<string, string> = values) => evaluate({ kind: "formula", formula }, (name) => from[name] ?? "");

  it("multiplies before it adds, and brackets come first", () => {
    expect(work("1 + 2 * 3")).toBe("7");
    expect(work("(1 + 2) * 3")).toBe("9");
    expect(work("2 * 3 + 4 * 5")).toBe("26");
    expect(work("10 - 4 - 3")).toBe("3");
    expect(work("10 - (4 - 3)")).toBe("9");
    expect(work("24 / 4 / 2")).toBe("3");
    expect(work("24 / (4 / 2)")).toBe("12");
    expect(work("2 * 3 / 4")).toBe("1.5");
    expect(work("1 - 2 * 3 + 4 / 2")).toBe("-3");
    expect(work("((((7))))")).toBe("7");
  });

  it("takes a minus in front", () => {
    expect(work("-a")).toBe("-1");
    expect(work("-a + b")).toBe("1");
    expect(work("a - -b")).toBe("3");
    expect(work("--b")).toBe("2");
    expect(work("-(a + b) * c")).toBe("-9");
    expect(work("2 * -3")).toBe("-6");
    expect(work("-0")).toBe("0");
  });

  it("reads numbers and field names", () => {
    expect(work("1.5 + .5 + 2.")).toBe("4");
    expect(work("Price * Quantity")).toBe("59.97");
    expect(work("Unit\\ Price * 2")).toBe("5");
    expect(work("order.total + order\\.total")).toBe("20");
    expect(work("group\\.child")).toBe("4");
    expect(work("2x + 1")).toBe("8");
    expect(work("a\\+b + 1")).toBe("101");
    expect(work("a+b + 1")).toBe("4");
    expect(work("\\1")).toBe("0");
    expect(fieldsUsed({ kind: "formula", formula: "a + b * a - Unit\\ Price / order.total" })).toEqual(["a", "b", "Unit Price", "order.total"]);
    expect(fieldsUsed({ kind: "formula", formula: "1 + 2" })).toEqual([]);
    expect(fieldsUsed({ kind: "formula", formula: "1 +" })).toEqual([]);
    expect(fieldsUsed({ kind: "simple", op: "SUM", fields: ["a", "b", "a"] })).toEqual(["a", "b"]);
    expect(fieldsUsed({ kind: "custom", script: 'getField("a")' })).toEqual([]);
    expect(fieldsUsed({ kind: "none" })).toEqual([]);
  });

  it("writes a field's name as a formula needs it", () => {
    expect(fieldReference("Price")).toBe("Price");
    expect(fieldReference("Unit Price")).toBe("Unit\\ Price");
    expect(fieldReference("order.total")).toBe("order\\.total");
    expect(fieldReference("a+b")).toBe("a\\+b");
    expect(fieldReference("42")).toBe("\\42");
    for (const name of ["Price", "Unit Price", "order.total", "a+b", "42", "4.2", "naïve", "x\\y", "(z)", "€", "a$"]) {
      expect(parseFormula(fieldReference(name)), name).toEqual({ type: "field", name });
    }
  });

  it("counts empty and non-numeric values as 0, and takes a comma for the point", () => {
    expect(work("empty + 5")).toBe("5");
    expect(work("word + 5")).toBe("5");
    expect(work("missing + 5")).toBe("5");
    expect(work("comma * 2")).toBe("3");
    expect(makeNumber("")).toBe(0);
    expect(makeNumber("abc")).toBe(0);
    expect(makeNumber("1,234.5")).toBe(0);
    expect(makeNumber("1e3")).toBe(0);
    expect(makeNumber(" -12,5 ")).toBe(-12.5);
    expect(makeNumber("+.5")).toBe(0.5);
    expect(makeNumber("5.")).toBe(5);
    expect(makeNumber(".")).toBe(0);
    expect(makeNumber("-")).toBe(0);
  });

  it("gives an empty value for a division by zero", () => {
    expect(work("1 / 0")).toBe("");
    expect(work("a / empty")).toBe("");
    expect(work("5 + 1 / (b - 2)")).toBe("");
    expect(work("0 / 5")).toBe("0");
  });

  it("hides binary noise and never writes an exponent", () => {
    expect(work("0.1 + 0.2")).toBe("0.3");
    expect(work("1.1 * 3")).toBe("3.3");
    expect(work("a / 3")).toBe("0.333333333333");
    expect(work("2 / 3")).toBe("0.666666666667");
    expect(work("x * x", { x: "1000000000000" })).toBe("1000000000000000000000000");
    expect(work("x * x * 3", { x: "100000000000" })).toBe("30000000000000000000000");
    expect(work("x * 0.001", { x: "0.0000001" })).toBe("0.0000000001");
    expect(work("0 - x * 0.001", { x: "0.00000015" })).toBe("-0.00000000015");
    expect(work("123456789012 + 0.5")).toBe("123456789013");
    expect(work("19.99 * 3")).toBe("59.97");
    expect(work("0.07 * 100")).toBe("7");
    expect(work("x * x", { x: "9".repeat(200) })).toBe("");
  });

  it("says what is wrong with a formula that is none", () => {
    for (const bad of ["", "   ", "1 +", "* 2", "(1 + 2", "1 + 2)", "1 2", "a b", "a $ b", "a = b", "1 + + 2", "()", "a \\", ".", "a , b", "naïve", "\"a\" + 1", "(".repeat(200) + "1" + ")".repeat(200)]) {
      expect(() => parseFormula(bad), bad).toThrow(/^The formula /);
      expect(evaluate({ kind: "formula", formula: bad }, () => "1"), bad).toBeNull();
    }
    expect(() => parseFormula("a $ b")).toThrow("The formula has a character it cannot have: $ (in a field's name, put a backslash before it).");
    expect(() => parseFormula("(1 + 2")).toThrow("The formula has a bracket that is not closed.");
    expect(() => parseFormula("a b")).toThrow("The formula is missing + - * or / between two of its parts.");
  });

  it("carries out Acrobat's simple calculations", () => {
    const simple = (op: "SUM" | "PRD" | "AVG" | "MIN" | "MAX", fields: string[], from: Record<string, string> = values) =>
      evaluate({ kind: "simple", op, fields }, (name) => from[name] ?? "");
    expect(simple("SUM", ["a", "b", "c"])).toBe("6");
    expect(simple("SUM", ["a", "empty", "word", "comma"])).toBe("2.5");
    expect(simple("SUM", ["x", "y"], { x: "0.1", y: "0.2" })).toBe("0.3");
    expect(simple("PRD", ["b", "c"])).toBe("6");
    expect(simple("PRD", ["b", "empty"])).toBe("0");
    // The average is over every field listed, empty ones too.
    expect(simple("AVG", ["a", "b", "c"])).toBe("2");
    expect(simple("AVG", ["a", "b", "empty"])).toBe("1");
    expect(simple("AVG", ["a", "b"])).toBe("1.5");
    expect(simple("MIN", ["c", "a", "b"])).toBe("1");
    expect(simple("MIN", ["c", "empty", "b"])).toBe("0");
    expect(simple("MIN", ["x", "y"], { x: "-3", y: "-5" })).toBe("-5");
    expect(simple("MAX", ["a", "c", "b"])).toBe("3");
    expect(simple("MAX", ["x", "y"], { x: "-3", y: "-5" })).toBe("-3");
    expect(simple("MAX", ["x", "empty"], { x: "-3" })).toBe("0");
    expect(simple("SUM", [])).toBe("0");
    expect(simple("PRD", [])).toBe("1");
    expect(simple("AVG", [])).toBe("0");
    expect(simple("MIN", [])).toBe("0");
    expect(simple("MAX", [])).toBe("0");
  });

  it("does not work out what it does not know", () => {
    let asked = 0;
    const ask = () => {
      asked++;
      return "1";
    };
    expect(evaluate({ kind: "none" }, ask)).toBeNull();
    expect(evaluate({ kind: "custom", script: "event.value = 42;" }, ask)).toBeNull();
    expect(asked).toBe(0);
  });
});

describe("the order of calculation", () => {
  const fields = (spec: Record<string, string[]>) => Object.entries(spec).map(([name, uses]) => ({ name, uses }));

  it("is the document's own order, each calculated field once", () => {
    const all = fields({ total: ["subtotal", "tax"], tax: ["subtotal"], subtotal: ["price", "quantity"] });
    expect(order(all, ["subtotal", "tax", "total"])).toEqual(["subtotal", "tax", "total"]);
    // Kept even when it is not the order of dependence: Acrobat runs it as it stands.
    expect(order(all, ["total", "tax", "subtotal"])).toEqual(["total", "tax", "subtotal"]);
    expect(order(all, ["tax", "price", "tax", "subtotal", "gone"])).toEqual(["tax", "subtotal"]);
    expect(order(all, [])).toEqual([]);
    expect(order([], ["a"])).toEqual([]);
  });

  it("finds fields that depend on themselves", () => {
    expect(cycles(fields({ total: ["subtotal", "tax"], tax: ["subtotal"], subtotal: ["price", "quantity"] }))).toEqual([]);
    expect(cycles(fields({ a: ["b"], b: ["a"] }))).toEqual([["a", "b"]]);
    expect(cycles(fields({ s: ["s"] }))).toEqual([["s"]]);
    expect(cycles(fields({ a: ["b"], b: ["c"], c: ["a"], d: ["a"] }))).toEqual([["a", "b", "c"]]);
    expect(cycles(fields({ a: ["b"], b: ["a"], x: ["y", "input"], y: ["z"], z: ["x"], free: ["a", "x"] }))).toEqual([["a", "b"], ["x", "y", "z"]]);
    // Two circles through one field are one group.
    expect(cycles(fields({ a: ["b", "c"], b: ["a"], c: ["a"] }))).toEqual([["a", "b", "c"]]);
    expect(cycles(fields({ a: ["input"], b: ["a", "a"] }))).toEqual([]);
    expect(cycles([])).toEqual([]);
    // Long chains do not run out of stack.
    const chain = Array.from({ length: 20000 }, (_, i) => ({ name: "f" + i, uses: ["f" + (i + 1)] }));
    expect(cycles(chain)).toEqual([]);
    chain[19999].uses = ["f0"];
    expect(cycles(chain)[0]).toHaveLength(20000);
  });
});
