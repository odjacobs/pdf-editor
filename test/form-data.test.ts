import { describe, expect, it } from "vitest";
import { exportFormData, formDataSummary, importFormData, resetForm } from "../src/engine/form-data";
import type { FormDataFormat } from "../src/engine/form-types";
import { fixture, mupdf, validatePdf } from "./helpers";

type Doc = InstanceType<typeof mupdf.PDFDocument>;
type Obj = ReturnType<Doc["newNull"]>;

const BOM = "\u{feff}";
const open = (bytes: Uint8Array): Doc => mupdf.Document.openDocument(bytes, "application/pdf").asPDF()!;
const save = (doc: Doc): Uint8Array => doc.saveToBuffer("").asUint8Array().slice();
const utf8 = (text: string) => new TextEncoder().encode(text);
const text = (bytes: Uint8Array) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
const FORMATS: FormDataFormat[] = ["fdf", "xfdf", "csv", "json", "txt"];

function pixels(doc: Doc): Uint8Array {
  // Saved and reopened, so that only what is in the file is drawn.
  const page = open(save(doc)).loadPage(0);
  const pixmap = page.toPixmap([1, 0, 0, 1, 0, 0], mupdf.ColorSpace.DeviceRGB, false, true);
  const out = new Uint8Array(pixmap.getPixels());
  pixmap.destroy();
  page.destroy();
  return out;
}

const values = (doc: Doc) => Object.fromEntries(formDataSummary(doc).map((f) => [f.name, f.values]));

/** The top-level field of this name. */
function topField(d: Doc, name: string): Obj {
  const fields = d.getTrailer().get("Root", "AcroForm", "Fields");
  for (let i = 0; i < fields.length; i++) {
    const t = fields.get(i).get("T");
    if (!t.isNull() && t.asString() === name) return fields.get(i);
  }
  throw new Error("no field " + name);
}

/**
 * A one-page form with a hierarchy of names, non-Latin names, a list allowing
 * several choices, a push button, a signature and a read-only field; with
 * `defaults`, most fields have a /DV.
 */
function formPdf(defaults = false): Uint8Array {
  const d = new mupdf.PDFDocument();
  d.insertPage(-1, d.addPage([0, 0, 612, 792], 0, {}, ""));
  const N = (v: string) => d.newName(v);
  const S = (v: string) => d.newString(v);
  const arr = (...v: (Obj | number)[]) => {
    const a = d.newArray();
    for (const x of v) a.push(typeof x === "number" ? d.newInteger(x) : x);
    return a;
  };
  const dict = (entries: Record<string, Obj | number>) => {
    const o = d.newDictionary();
    for (const [k, v] of Object.entries(entries)) o.put(k, typeof v === "number" ? d.newInteger(v) : v);
    return o;
  };
  const dv = (v: Obj): Record<string, Obj> => (defaults ? { DV: v } : {});
  const page = d.findPage(0);
  const annots = d.newArray();
  page.put("Annots", annots);
  const fields = d.newArray();
  let y = 760;
  const widget = (entries: Record<string, Obj | number>) => {
    y -= 45;
    const w = d.addObject(dict({ Type: N("Annot"), Subtype: N("Widget"), Rect: arr(72, y, 372, y + 36), P: page, F: 4, DA: S("/Helv 10 Tf 0 g"), ...entries }));
    annots.push(w);
    return w;
  };
  const group = (name: string, kids: Obj[]) => {
    const node = d.addObject(dict({ T: S(name) }));
    node.put("Kids", arr(...kids));
    for (const kid of kids) kid.put("Parent", node);
    return node;
  };
  const states = (on: string) => {
    const look = (drawing: string) => d.addStream(drawing, dict({ Type: N("XObject"), Subtype: N("Form"), BBox: arr(0, 0, 20, 20) }));
    return dict({ N: dict({ [on]: look("0 0 20 20 re f"), Off: look("") }) });
  };

  const first = widget({ FT: N("Tx"), T: S("first name"), ...dv(S("Ada")) });
  const last = widget({ FT: N("Tx"), T: S("last"), Ff: 1 << 12 });
  fields.push(group("person", [group("full", [first, last])]));
  fields.push(widget({ FT: N("Tx"), T: S("Ünï 名前"), ...dv(S("Zoë")) }));
  fields.push(widget({ FT: N("Btn"), T: S("agree"), V: N("Off"), AS: N("Off"), AP: states("Yes"), ...dv(N("Yes")) }));
  const radio = d.addObject(dict({ FT: N("Btn"), T: S("size"), Ff: 1 << 15, V: N("Off"), Opt: arr(S("small"), S("large")), ...dv(N("1")) }));
  radio.put("Kids", arr(widget({ Parent: radio, AS: N("Off"), AP: states("0") }), widget({ Parent: radio, AS: N("Off"), AP: states("1") })));
  fields.push(radio);
  fields.push(widget({ FT: N("Ch"), T: S("colour"), Ff: 1 << 17, Opt: arr(S("red"), S("green")), ...dv(S("green")) }));
  const days = arr(arr(S("m"), S("Monday")), arr(S("t"), S("Tuesday")), arr(S("w"), S("Wednesday")));
  fields.push(widget({ FT: N("Ch"), T: S("days"), Ff: 1 << 21, Opt: days, ...dv(arr(S("m"), S("w"))) }));
  fields.push(widget({ FT: N("Tx"), T: S("2"), Ff: 1, V: S("fixed") }));
  fields.push(widget({ FT: N("Btn"), T: S("send"), Ff: 1 << 16 }));
  fields.push(widget({ FT: N("Sig"), T: S("signature") }));
  d.getTrailer().get("Root").put("AcroForm", d.addObject(dict({ Fields: fields, DR: dict({ Font: dict({ Helv: d.addSimpleFont(new mupdf.Font("Helvetica")) }) }) })));
  return save(d);
}

const NAMES = ["person.full.first name", "person.full.last", "Ünï 名前", "agree", "size", "colour", "days", "2"];
const FILLED = {
  "person.full.first name": 'Grace "Amazing", Hopper',
  "person.full.last": "line one\nline two",
  "Ünï 名前": "Привет 世界",
  agree: "Yes",
  size: "large",
  colour: "red",
  days: ["t", "w"],
  "2": "fixed",
};
const AS_VALUES = Object.fromEntries(Object.entries(FILLED).map(([k, v]) => [k, Array.isArray(v) ? v : [v]]));
const EMPTY = {
  "person.full.first name": [""], "person.full.last": [""], "Ünï 名前": [""], agree: ["Off"], size: ["Off"], colour: [""], days: [""], "2": [""],
};

const filled = () => {
  const d = open(formPdf());
  expect(importFormData(d, utf8(JSON.stringify(FILLED)))).toEqual({ set: 8, skipped: [] });
  return open(save(d));
};

const addComment = (d: Doc) => {
  const page = d.loadPage(0);
  const note = page.createAnnotation("Text");
  note.setRect([500, 40, 520, 60]);
  note.setContents("a secret remark");
  note.update();
};

describe("what is exported", () => {
  it("lists the fields that carry data, in document order", () => {
    const d = filled();
    expect(formDataSummary(d).map((f) => f.name)).toEqual(NAMES);
    expect(formDataSummary(d).map((f) => f.type)).toEqual(["text", "text", "text", "checkbox", "radio", "combo", "list", "text"]);
    expect(values(d)).toEqual(AS_VALUES);
  });

  it("writes JSON in document order, names that are numbers included", () => {
    const out = text(exportFormData(filled(), "json"));
    expect(out.endsWith("}\n")).toBe(true);
    expect(out).toContain('\n  "days": [\n    "t",\n    "w"\n  ],\n  "2": "fixed"\n}');
    expect([...out.matchAll(/^  "((?:[^"\\]|\\.)*)":/gm)].map((m) => m[1])).toEqual(NAMES);
    expect(JSON.parse(out)).toEqual(FILLED);
  });

  it("writes CSV with a byte order mark, CRLF and quoting", () => {
    expect(text(exportFormData(filled(), "csv"))).toBe(
      BOM +
        "person.full.first name,person.full.last,Ünï 名前,agree,size,colour,days,2\r\n" +
        '"Grace ""Amazing"", Hopper","line one\nline two",Привет 世界,Yes,large,red,t; w,fixed\r\n',
    );
  });

  it("writes tab-separated text without tabs or newlines in values", () => {
    const d = filled();
    importFormData(d, utf8(JSON.stringify({ "person.full.last": "a\tb\r\nc\rd" })));
    const [head, row, end] = text(exportFormData(d, "txt")).split("\r\n");
    expect(head).toBe(BOM + NAMES.join("\t"));
    expect(row.split("\t")[1]).toBe("a b c d");
    expect(end).toBe("");
  });

  it.each(["fdf", "xfdf"] as const)("writes %s with the file name and no comments", (format) => {
    const d = filled();
    addComment(d);
    const out = text(exportFormData(d, format, "a (1).pdf"));
    expect(out).not.toMatch(/annot|secret/i);
    expect(out).toContain(format === "fdf" ? "/F (a \\(1\\).pdf)" : '<f href="a (1).pdf"/>');
  });
});

describe("round trips", () => {
  for (const format of FORMATS) {
    it("brings values and looks back through " + format, () => {
      const d = filled();
      const want = pixels(d);
      const data = exportFormData(d, format, "form.pdf");
      expect(resetForm(d)).toBe(8);
      expect(values(d)).toEqual(EMPTY);
      expect(pixels(d)).not.toEqual(want);
      expect(importFormData(d, data, "data." + format).set).toBe(8);
      // Tab-separated text cannot hold a line break.
      expect(values(d)).toEqual(format === "txt" ? { ...AS_VALUES, "person.full.last": ["line one line two"] } : AS_VALUES);
      if (format !== "txt") expect(pixels(d)).toEqual(want);
      validatePdf(save(d));
    });

    it("works on form.pdf through " + format, () => {
      const d = open(fixture("form.pdf"));
      const colour = (() => {
        const options = topField(d, "colour").get("Opt");
        const last = options.get(options.length - 1);
        return (last.isArray() ? last.get(0) : last).asString();
      })();
      const radio = topField(d, "size").get("Kids").get(1).get("AP", "N");
      let size = "";
      radio.forEach((_, key) => {
        if (key !== "Off") size = String(key);
      });
      const fill = { name: "Ada Lovelace", notes: "Notes, with a comma", agree: "Yes", size, colour };
      expect(importFormData(d, utf8(JSON.stringify(fill))).skipped).toEqual([]);
      const want = pixels(d);
      const wanted = values(d);
      expect(wanted.colour).toEqual([colour]);
      expect(wanted.size).not.toEqual(["Off"]);
      const data = exportFormData(d, format);
      expect(resetForm(d, ["name", "notes", "agree", "size", "colour"])).toBeGreaterThan(2);
      expect(pixels(d)).not.toEqual(want);
      expect(importFormData(d, data).skipped).toEqual([]);
      expect(values(d)).toEqual(wanted);
      expect(pixels(d)).toEqual(want);
      validatePdf(save(d));
    });
  }
});

describe("what is left out", () => {
  it("says why for each", () => {
    const d = open(formPdf());
    const out = importFormData(d, utf8(JSON.stringify({ gone: "x", size: "huge", colour: "mauve", days: ["m", "x"], send: "x", signature: "x", agree: ["Yes", "Off"], "person.full.last": true })));
    expect(out.set).toBe(0);
    const notes = out.skipped.join("\n");
    for (const line of [
      '"gone": the form has no field with this name',
      '"size": the field has no choice "huge"',
      '"colour": the field has no choice "mauve"',
      '"days": the field has no choice "x"',
      '"send": this kind of field has no data',
      '"signature": this kind of field has no data',
      '"agree": it can have only one value, but the file gives 2',
      '"person.full.last": its value is not text',
    ]) expect(notes).toContain(line);
    expect(out.skipped).toHaveLength(8);
  });

  it.each(["csv", "fdf", "xfdf"] as const)("fills in read-only fields and says so, from %s", (format) => {
    const source = open(formPdf());
    importFormData(source, utf8('{"2": "changed"}'));
    const d = open(formPdf());
    const out = importFormData(d, exportFormData(source, format));
    expect(values(d)["2"]).toEqual(["changed"]);
    expect(out.skipped).toEqual(['Field "2": it is read-only, but the program filled it.']);
  });

  it.each([
    ["XFDF", '<xfdf><annots><text page="0" rect="1,1,9,9"/></annots><fields><field name="agree"><value>Yes</value></field></fields></xfdf>'],
    ["FDF", "%FDF-1.2\n1 0 obj\n<</FDF<</Annots[2 0 R]/Fields[<</T(agree)/V/Yes>>]>>>>\nendobj\n2 0 obj\n<</Type/Annot/Subtype/Square/Page 0/Rect[0 0 9 9]>>\nendobj\ntrailer\n<</Root 1 0 R>>\n%%EOF\n"],
  ])("ignores the comments of an %s file", (_, data) => {
    const d = open(formPdf());
    const count = d.findPage(0).get("Annots").length;
    expect(importFormData(d, utf8(data))).toEqual({ set: 1, skipped: [] });
    expect(d.findPage(0).get("Annots").length).toBe(count);
  });
});

describe("telling the format", () => {
  const set = (data: Uint8Array, name?: string) => {
    const d = open(formPdf());
    const out = importFormData(d, data, name);
    return { out, last: values(d)["person.full.last"][0] };
  };

  it.each(FORMATS)("goes by the contents of %s, whatever the file is called", (format) => {
    const source = open(formPdf());
    importFormData(source, utf8('{"person.full.last": "Hopper"}'));
    const data = exportFormData(source, format);
    for (const name of [undefined, "x.csv", "x.json", "x.fdf", "x.xfdf", "x.txt", "x.dat"]) expect(set(data, name).last).toBe("Hopper");
  });

  it("uses the name where the contents leave it open", () => {
    // One column: only the name says that the comma is not a separator.
    expect(set(utf8("person.full.last\r\nHopper, G\r\n"), "x.txt").last).toBe("Hopper, G");
    // A first name that starts like JSON or XML.
    expect(set(utf8("{x},person.full.last\n1,Hopper\n"), "x.csv").last).toBe("Hopper");
    expect(set(utf8("<x>,person.full.last\n1,Hopper\n"), "x.csv").last).toBe("Hopper");
    expect(() => set(utf8("{x},person.full.last\n1,Hopper\n"))).toThrow("damaged JSON");
  });

  it("reads UTF-16 and the Windows code page", () => {
    const utf16 = Uint8Array.from([0xff, 0xfe, ...[..."person.full.last\tcolour\r\nЖ\tred\r\n"].flatMap((c) => [c.charCodeAt(0) & 255, c.charCodeAt(0) >> 8])]);
    expect(set(utf16).last).toBe("Ж");
    const ansi = set(Uint8Array.from("person.full.last\r\nZo\xeb\r\n", (c) => c.charCodeAt(0)), "x.csv");
    expect(ansi.last).toBe("Zoë");
    expect(ansi.out.skipped).toEqual(["The file is not in UTF-8. The program read it as Western European (Windows) text."]);
  });

  it.each([
    ["", "empty"],
    ["hello", "row of field names"],
    ["%PDF-1.7\n", "is a PDF"],
    ["%FDF-1.2\nrubbish", ""],
    ["<xfdf><fields>", "The XML is not correct"],
    ["<?xml version='1.0'?><html/>", "not an XFDF"],
    ["<html></html>", "not an XFDF"],
    ["<!DOCTYPE xfdf><xfdf/>", "DOCTYPE"],
    ['{"a": ', "damaged JSON"],
    ['a,b\n"open,1', "not closed"],
    ['a,b\n"x"y,1', "after a closing"],
    ["a\0b", "not a text file"],
  ])("refuses %j in plain words", (data, why) => {
    const d = open(formPdf());
    const before = values(d);
    expect(() => importFormData(d, utf8(data))).toThrow("The program cannot read form data from this file: ");
    expect(() => importFormData(d, utf8(data))).toThrow(why);
    expect(values(d)).toEqual(before);
  });
});

describe("CSV", () => {
  const read = (csv: string) => {
    const d = open(formPdf());
    const out = importFormData(d, utf8(csv), "x.csv");
    return { ...out, first: values(d)["person.full.first name"][0], last: values(d)["person.full.last"][0] };
  };
  const HEAD = "person.full.first name,person.full.last";

  it.each([
    ["CRLF", HEAD + "\r\nA,B\r\n", "A", "B"],
    ["LF", HEAD + "\nA,B\n", "A", "B"],
    ["CR", HEAD + "\rA,B\r", "A", "B"],
    ["no final line end", HEAD + "\nA,B", "A", "B"],
    ["a byte order mark", BOM + HEAD + "\nA,B\n", "A", "B"],
    ["quotes, commas and line breaks", HEAD + '\r\n"a ""b"", c","d\r\ne\nf"\r\n', 'a "b", c', "d\r\ne\nf"],
    ["quoted names", '"person.full.first name","person.full.last"\nA,B\n', "A", "B"],
    ["an empty last cell", HEAD + "\nA,", "A", ""],
    ["a quote inside an unquoted cell", HEAD + '\n5" pipe,B\n', '5" pipe', "B"],
    ["blank lines", HEAD + "\n\nA,B\n\n\n", "A", "B"],
  ])("reads %s", (_, csv, first, last) => {
    expect(read(csv)).toEqual({ set: 2, skipped: [], first, last });
  });

  it("uses the first row of values and counts the rest", () => {
    expect(read(HEAD + "\nA,B\nC,D\nE,F\n")).toMatchObject({ first: "A", skipped: ["The program used only the first row of values. It ignored 2 more rows."] });
    expect(read(HEAD + "\nA,B\nC,D\n").skipped[0]).toContain("1 more row.");
  });

  it("notes short, long and repeated columns", () => {
    expect(read(HEAD + "\nA\n").skipped).toEqual(['Field "person.full.last": the file has no value for it']);
    expect(read(HEAD + "\nA,B,C\n").skipped[0]).toContain("extra values");
    expect(read("person.full.last,person.full.last\nA,B\n")).toMatchObject({ last: "A", set: 1 });
  });

  it("keeps a choice containing the joining mark whole", () => {
    const d = open(formPdf());
    topField(d, "days").get("Opt").push(d.newString("a; b"));
    expect(importFormData(d, utf8("days\na; b\n"), "x.csv").skipped).toEqual([]);
    expect(values(d).days).toEqual(["a; b"]);
  });

  it("keeps an empty value of a one-field form", () => {
    for (const [csv, name] of [['person.full.last\r\n""\r\n', "x.csv"], ["person.full.last\r\n\r\n", "x.txt"]]) {
      expect(importFormData(open(formPdf()), utf8(csv), name)).toEqual({ set: 1, skipped: [] });
    }
  });
});

describe("reset", () => {
  const DEFAULTS = {
    "person.full.first name": ["Ada"], "person.full.last": [""], "Ünï 名前": ["Zoë"], agree: ["Yes"], size: ["large"], colour: ["green"], days: ["m", "w"],
  };

  it("goes back to the defaults, and redraws", () => {
    const d = open(formPdf(true));
    importFormData(d, exportFormData(filled(), "fdf"));
    // The check box and radio buttons already hold their defaults; the
    // read-only field has none, so "fixed" is emptied.
    expect(resetForm(d)).toBe(6);
    expect(values(d)).toEqual({ ...DEFAULTS, "2": [""] });
    expect(resetForm(d)).toBe(0);
    const fresh = open(formPdf(true));
    importFormData(fresh, utf8(JSON.stringify({ ...DEFAULTS, "2": "" })));
    expect(pixels(d)).toEqual(pixels(fresh));
    validatePdf(save(d));
  });

  it("empties fields that have no default", () => {
    const d = filled();
    expect(resetForm(d)).toBe(8);
    expect(values(d)).toEqual(EMPTY);
    expect(resetForm(d)).toBe(0);
    validatePdf(save(d));
  });

  it("resets only the fields named, a parent name standing for those under it", () => {
    const d = filled();
    expect(resetForm(d, ["person", "agree", "send", "nothing"])).toBe(3);
    expect(values(d)).toMatchObject({ "person.full.first name": [""], "person.full.last": [""], agree: ["Off"], size: ["large"] });
  });
});
