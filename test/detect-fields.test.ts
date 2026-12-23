/// Finding where form fields belong on a flat form: each kind of place on a
/// page of its own, the drawings that are only decoration, a whole form as it
/// stands, turned and cropped, and pages that already have fields.
import { describe, expect, it } from "vitest";
import { cleanLabel, detectFields, useMupdf } from "../src/engine/detect-fields";
import type { FieldProposal, FieldType } from "../src/engine/form-types";
import type { Rect } from "../src/engine/types";
import { fixture, mupdf } from "./helpers";

useMupdf(mupdf);

type Doc = InstanceType<typeof mupdf.PDFDocument>;

/** The pages are US Letter; the helpers take page space: points from the top-left, y down. */
const WIDTH = 612;
const HEIGHT = 792;
const num = (v: number) => String(Math.round(v * 1000) / 1000);

/** A stroked line from (x0, y) to (x1, y). */
const rule = (x0: number, y: number, x1: number, width = 0.5) =>
  num(width) + " w " + num(x0) + " " + num(HEIGHT - y) + " m " + num(x1) + " " + num(HEIGHT - y) + " l S";
const upright = (x: number, y0: number, y1: number, width = 0.5) =>
  num(width) + " w " + num(x) + " " + num(HEIGHT - y0) + " m " + num(x) + " " + num(HEIGHT - y1) + " l S";
/** A line drawn as a thin black rectangle, as many programs draw them. */
const filledRule = (x0: number, y: number, x1: number, width = 0.8) =>
  "0 g " + num(x0) + " " + num(HEIGHT - y - width / 2) + " " + num(x1 - x0) + " " + num(width) + " re f";
/** A stroked rectangle with its top-left corner at (x, y). */
const box = (x: number, y: number, w: number, h: number, width = 0.5) =>
  num(width) + " w " + num(x) + " " + num(HEIGHT - y - h) + " " + num(w) + " " + num(h) + " re S";
/** A stroked circle around (cx, cy). */
function circle(cx: number, cy: number, r: number, width = 0.5, paint = "S"): string {
  const k = 0.5523 * r;
  const y = HEIGHT - cy;
  const p = (...v: number[]) => v.map(num).join(" ");
  return [
    num(width) + " w " + p(cx - r, y) + " m",
    p(cx - r, y + k, cx - k, y + r, cx, y + r) + " c",
    p(cx + k, y + r, cx + r, y + k, cx + r, y) + " c",
    p(cx + r, y - k, cx + k, y - r, cx, y - r) + " c",
    p(cx - k, y - r, cx - r, y - k, cx - r, y) + " c h " + paint,
  ].join(" ");
}
/** Text in Helvetica (F1) or Helvetica-Bold (F2), its baseline starting at (x, y). */
const text = (x: number, y: number, words: string, size = 10, font = "F1") =>
  "BT /" + font + " " + size + " Tf " + num(x) + " " + num(HEIGHT - y) + " Td (" + words.replace(/[()\\]/g, "\\$&") + ") Tj ET";

interface Setup {
  rotate?: number;
  crop?: [number, number, number, number];
  /** Fields the page already has: name and /Rect in PDF space. */
  widgets?: { name: string; rect: [number, number, number, number] }[];
  /** A form drawn with /Fm Do: its content and its matrix. */
  form?: { content: string; matrix: number[] };
}

function build(content: string[], setup: Setup = {}): Doc {
  const d = new mupdf.PDFDocument();
  const font = (name: string) => d.addObject({ Type: d.newName("Font"), Subtype: d.newName("Type1"), BaseFont: d.newName(name) });
  const xobjects: Record<string, unknown> = {};
  if (setup.form) {
    xobjects.Fm = d.addStream(setup.form.content, {
      Type: d.newName("XObject"), Subtype: d.newName("Form"), BBox: [0, 0, 600, 600], Matrix: setup.form.matrix,
    });
  }
  const resources = d.addObject({ Font: { F1: font("Helvetica"), F2: font("Helvetica-Bold") }, XObject: xobjects });
  const page = d.addPage([0, 0, WIDTH, HEIGHT], (setup.rotate ?? 0) as 0, resources, content.join("\n"));
  if (setup.crop) page.put("CropBox", setup.crop);
  if (setup.widgets) {
    page.put(
      "Annots",
      setup.widgets.map((w) =>
        d.addObject({
          Type: d.newName("Annot"), Subtype: d.newName("Widget"), FT: d.newName("Tx"), T: d.newString(w.name), Rect: w.rect, P: page,
        }),
      ),
    );
  }
  d.insertPage(-1, page);
  return d;
}
const detect = (content: string[], setup?: Setup) => detectFields(build(content, setup), 0);

interface Want {
  type: FieldType;
  bounds: Rect;
  /** Undefined for a field with no name. */
  name?: string;
  multiline?: boolean;
  comb?: boolean;
  maxLength?: number;
  exportValue?: string;
  date?: boolean;
  rotation?: number;
}

/** The fields found are these, in this order, each within 2 points of where it should be. */
function expectFields(got: FieldProposal[], want: Want[]) {
  const brief = (list: { type: string; bounds: Rect; name?: string }[]) => list.map((f) => f.type + " " + (f.name ?? "-") + " " + f.bounds.map((v) => Math.round(v)).join(","));
  expect(brief(got.map((g) => ({ ...g, name: g.props?.name }))).length, brief(got.map((g) => ({ ...g, name: g.props?.name }))).join(" | ")).toBe(want.length);
  got.forEach((g, i) => {
    const w = want[i];
    const what = "field " + i + " (" + (w.name ?? "unnamed") + "): " + JSON.stringify(g);
    expect(g.type, what).toBe(w.type);
    for (let k = 0; k < 4; k++) expect(Math.abs(g.bounds[k] - w.bounds[k]), what + " bounds[" + k + "]").toBeLessThanOrEqual(2);
    expect(g.props?.name, what).toBe(w.name);
    expect(g.props?.tooltip === undefined, what).toBe(w.name === undefined);
    expect(g.props?.multiline ?? false, what).toBe(w.multiline ?? false);
    expect(g.props?.comb ?? false, what).toBe(w.comb ?? false);
    expect(g.props?.maxLength, what).toBe(w.maxLength);
    expect(g.props?.exportValue, what).toBe(w.exportValue);
    expect(g.props?.format, what).toEqual(w.date ? { kind: "date", pattern: "yyyy-mm-dd" } : undefined);
    expect(g.props?.rotation, what).toBe(w.rotation);
    expect(g.confidence, what).toBeGreaterThan(0);
    expect(g.confidence, what).toBeLessThanOrEqual(1);
    expect(g.why.length, what).toBeGreaterThan(5);
  });
}

const touches = (a: Rect, b: Rect) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
function expectApart(got: FieldProposal[]) {
  for (let i = 0; i < got.length; i++) {
    for (let j = i + 1; j < got.length; j++) expect(touches(got[i].bounds, got[j].bounds), i + " and " + j + " overlap").toBe(false);
  }
}

describe("lines to write on", () => {
  it("a stroked rule after its label is a text field sitting on the rule", () => {
    const got = detect([text(72, 100, "Name:"), rule(120, 102, 320)]);
    // 1.35 times the 10 point text high.
    expectFields(got, [{ type: "text", bounds: [120, 88.5, 320, 102], name: "Name" }]);
    expect(got[0].why).toBe('a line after "Name:"');
    expect(got[0].props?.tooltip).toBe("Name");
  });

  it("a rule drawn as a thin filled rectangle, with its label above", () => {
    const got = detect([text(72, 140, "Email address"), filledRule(72, 162, 300)]);
    expectFields(got, [{ type: "text", bounds: [72, 148.5, 300, 162], name: "Email address" }]);
  });

  it("a rule drawn inside a form, where the form puts it", () => {
    // The form's matrix stretches a 100 point line to 200 and moves it to x 150, 192 from the top.
    const got = detect([text(72, 190, "Name:"), "/Fm Do"], { form: { content: "0.5 w 0 0 m 100 0 l S", matrix: [2, 0, 0, 1, 150, 600] } });
    expectFields(got, [{ type: "text", bounds: [150, 178.5, 350, 192], name: "Name" }]);
  });

  it("a run of underscores in the text", () => {
    // In Helvetica at 10 points "Phone: " is 34.5 wide and each of the 22 underscores 5.56.
    const got = detect([text(72, 200, "Phone: ______________________")]);
    expectFields(got, [{ type: "text", bounds: [106.5, 187.5, 228.8, 201], name: "Phone" }]);
  });

  it("a row of dots in the text, but not one that leads to a page number", () => {
    // "City " is 20 wide and each of the 28 dots 2.78.
    const got = detect([text(72, 230, "City ............................"), text(72, 260, "Chapter one ........................ 12")]);
    expectFields(got, [{ type: "text", bounds: [92, 216.5, 169.8, 230], name: "City" }]);
  });

  it("the field is higher beside larger text, and lower under text close above", () => {
    const large = detect([text(72, 100, "Name:", 16), rule(130, 102, 330)]);
    // The label is larger than one and a half times the page's text can be: 1.35 * 16.
    expectFields(large, [{ type: "text", bounds: [130, 80.4, 330, 102], name: "Name" }]);
    const tight = detect([text(72, 100, "Name:"), rule(120, 102, 320), text(150, 91, "as in your passport", 6)]);
    // The small print's letters end 1.3 below its baseline at 91; the field starts under them.
    expectFields(tight, [{ type: "text", bounds: [120, 92.8, 320, 102], name: "Name" }]);
  });

  it("a rule shorter than 40 points is left alone", () => {
    expect(detect([text(72, 100, "Name:"), rule(120, 102, 150)])).toEqual([]);
  });

  it("a rule with text printed over part of it gives a field where it is clear", () => {
    // "(in words)" runs from 300 to 343.5; the field stops a point and a half short of it,
    // and the 36.5 points of rule left after it are too few for a field.
    const got = detect([text(72, 100, "Amount:"), rule(120, 102, 380), text(300, 96, "(in words)")]);
    expectFields(got, [{ type: "text", bounds: [120, 88.5, 298.5, 102], name: "Amount" }]);
    // A longer rule has room for a second field after the words.
    const two = detect([text(72, 100, "Amount:"), rule(120, 102, 440), text(300, 96, "(in words)")]);
    expect(two.map((g) => g.bounds.map(Math.round))).toEqual([[120, 89, 299, 102], [345, 89, 440, 102]]);
    expectApart(two);
  });

  it("lines under one another go on from the first", () => {
    const got = detect([text(72, 100, "Address:"), rule(150, 102, 540), rule(150, 126, 540), rule(150, 150, 540)]);
    expectFields(got, [
      { type: "text", bounds: [150, 88.5, 540, 102], name: "Address" },
      { type: "text", bounds: [150, 112.5, 540, 126], name: "Address 2" },
      { type: "text", bounds: [150, 136.5, 540, 150], name: "Address 3" },
    ]);
    expectApart(got);
  });
});

describe("boxes to write in", () => {
  it("an empty box is a text field inside its border", () => {
    const got = detect([text(72, 100, "Company:"), box(140, 88, 200, 18, 1)]);
    expectFields(got, [{ type: "text", bounds: [141, 89, 339, 105], name: "Company" }]);
    expect(got[0].why).toBe('an empty box after "Company:"');
  });

  it("a box drawn as four separate lines", () => {
    const got = detect([text(72, 100, "Company:"), rule(140, 88, 340), rule(140, 106, 340), upright(140, 88, 106), upright(340, 88, 106)]);
    expectFields(got, [{ type: "text", bounds: [140.5, 88.5, 339.5, 105.5], name: "Company" }]);
  });

  it("a box outlined by a grey rectangle with a white one inside it", () => {
    const outline = "0.5 g 140 686 200 18 re f 1 g 141 687 198 16 re f 0 g";
    const got = detect([outline, text(72, 100, "Company:")]);
    expectFields(got, [{ type: "text", bounds: [141.5, 89.5, 338.5, 104.5], name: "Company" }]);
  });

  it("a tall empty box takes several lines", () => {
    const got = detect([text(72, 140, "Comments"), box(72, 150, 300, 90)]);
    expectFields(got, [{ type: "text", bounds: [72.5, 150.5, 371.5, 239.5], name: "Comments", multiline: true }]);
  });

  it("a box with something in it is not a field", () => {
    expect(detect([box(140, 88, 200, 18), text(146, 101, "Office use only")])).toEqual([]);
    expect(detect([text(72, 100, "Logo:"), box(140, 88, 200, 40), "1 w 150 697 m 300 672 l S"])).toEqual([]);
  });

  it("a box too small to write in is not a field", () => {
    expect(detect([text(72, 100, "Code:"), box(140, 90, 24, 9)])).toEqual([]);
  });
});

/** A grid of lines: columns at xs, rows at ys. */
const grid = (xs: number[], ys: number[]) => [
  ...ys.map((y) => rule(xs[0], y, xs[xs.length - 1])),
  ...xs.map((x) => upright(x, ys[0], ys[ys.length - 1])),
];

describe("tables", () => {
  it("empty cells beside a label and under a header are text fields", () => {
    const got = detect([
      ...grid([72, 232, 392], [100, 120, 140, 160]),
      text(76, 114, "Item"), text(236, 114, "Amount"),
      text(76, 134, "Rent"),
      text(76, 154, "Food"),
    ]);
    expectFields(got, [
      { type: "text", bounds: [232.5, 120.5, 391.5, 139.5], name: "Rent Amount" },
      { type: "text", bounds: [232.5, 140.5, 391.5, 159.5], name: "Food Amount" },
    ]);
    expect(got[0].why).toBe('an empty table cell under "Amount" beside "Rent"');
    expectApart(got);
  });

  it("an empty cell beside a label cell alone", () => {
    const got = detect([...grid([72, 172, 400], [100, 122]), text(76, 115, "Surname")]);
    expectFields(got, [{ type: "text", bounds: [172.5, 100.5, 399.5, 121.5], name: "Surname" }]);
  });

  it("empty cells under headers alone, drawn cell by cell", () => {
    const got = detect([
      box(72, 100, 100, 20), box(172, 100, 100, 20), box(72, 120, 100, 20), box(172, 120, 100, 20),
      text(76, 114, "Make"), text(176, 114, "Model"),
    ]);
    expectFields(got, [
      { type: "text", bounds: [72.5, 120.5, 171.5, 139.5], name: "Make" },
      { type: "text", bounds: [172.5, 120.5, 271.5, 139.5], name: "Model" },
    ]);
  });

  it("a table with text in every cell gives nothing", () => {
    const got = detect([
      ...grid([72, 232, 392], [100, 120, 140]),
      text(76, 114, "Item"), text(236, 114, "Amount"), text(76, 134, "Rent"), text(236, 134, "650.00"),
    ]);
    expect(got).toEqual([]);
  });

  it("a ruled grid with nothing in it gives nothing", () => {
    const lines = Array.from({ length: 11 }, (_, i) => 72 + 40 * i);
    expect(detect(grid(lines, lines.map((v) => v + 100)))).toEqual([]);
  });
});

describe("combs", () => {
  it("a row of adjacent equal small boxes is one comb field", () => {
    const boxes = Array.from({ length: 6 }, (_, i) => box(140 + 16 * i, 86, 16, 18));
    const got = detect([text(72, 100, "Postcode"), ...boxes]);
    expectFields(got, [{ type: "text", bounds: [140.5, 86.5, 235.5, 103.5], name: "Postcode", comb: true, maxLength: 6 }]);
    expect(got[0].why).toBe('a row of 6 equal small boxes after "Postcode"');
  });

  it("boxes with small even gaps between them are a comb too", () => {
    const boxes = Array.from({ length: 5 }, (_, i) => box(140 + 17 * i, 86, 14, 16));
    const got = detect([text(72, 100, "Account no."), ...boxes]);
    // From the first box's left side to the last one's right: 140 to 222.
    expectFields(got, [{ type: "text", bounds: [140.5, 86.5, 221.5, 101.5], name: "Account no", comb: true, maxLength: 5 }]);
    expect(got[0].props?.tooltip).toBe("Account no");
  });
});

describe("check boxes and radio buttons", () => {
  it("a small empty square with text after it is a check box", () => {
    const got = detect([box(72, 90, 10, 10), text(86, 99, "I agree to the terms")]);
    expectFields(got, [{ type: "checkbox", bounds: [72, 90, 82, 100], name: "I agree to the terms" }]);
    expect(got[0].why).toBe('a small empty square before "I agree to the terms"');
  });

  it("a check box with its label before it", () => {
    // "Subscribe" ends at 116.5.
    const got = detect([text(72, 99, "Subscribe"), box(120, 90, 10, 10)]);
    expectFields(got, [{ type: "checkbox", bounds: [120, 90, 130, 100], name: "Subscribe" }]);
  });

  it("check boxes in a row each take the label on their own side", () => {
    const got = detect([
      text(72, 99, "Contact me by:"),
      box(170, 90, 10, 10), text(184, 99, "Email"),
      box(240, 90, 10, 10), text(254, 99, "Phone"),
      box(310, 90, 10, 10), text(324, 99, "Post"),
    ]);
    expectFields(got, [
      { type: "checkbox", bounds: [170, 90, 180, 100], name: "Email" },
      { type: "checkbox", bounds: [240, 90, 250, 100], name: "Phone" },
      { type: "checkbox", bounds: [310, 90, 320, 100], name: "Post" },
    ]);
  });

  it("a square with no text by it, or with a cross in it, is not a check box", () => {
    expect(detect([box(72, 90, 10, 10)])).toEqual([]);
    const cross = "1 w 73 701 m 81 693 l S 73 693 m 81 701 l S";
    expect(detect([box(72, 90, 10, 10), cross, text(86, 99, "I agree")])).toEqual([]);
  });

  it("a small empty circle is a radio button", () => {
    const got = detect([circle(77, 95, 5), text(86, 99, "Express delivery")]);
    expectFields(got, [{ type: "radio", bounds: [72, 90, 82, 100], name: "Express delivery", exportValue: "Express delivery" }]);
  });

  it("circles in a row after one label are one group", () => {
    const got = detect([
      text(72, 100, "Gender:"),
      circle(130, 96, 5), text(139, 100, "Male"),
      circle(190, 96, 5), text(199, 100, "Female"),
      circle(260, 96, 5), text(269, 100, "Other"),
    ]);
    expectFields(got, [
      { type: "radio", bounds: [125, 91, 135, 101], name: "Gender", exportValue: "Male" },
      { type: "radio", bounds: [185, 91, 195, 101], name: "Gender", exportValue: "Female" },
      { type: "radio", bounds: [255, 91, 265, 101], name: "Gender", exportValue: "Other" },
    ]);
    expect(got[1].why).toBe('one of 3 small circles before "Female", after "Gender:"');
  });

  it("circles in a column under one label are one group", () => {
    const got = detect([
      text(72, 140, "Preferred contact"),
      circle(77, 156, 5), text(86, 160, "Email"),
      circle(77, 172, 5), text(86, 176, "Phone"),
      circle(77, 188, 5), text(86, 192, "Post"),
    ]);
    expectFields(got, [
      { type: "radio", bounds: [72, 151, 82, 161], name: "Preferred contact", exportValue: "Email" },
      { type: "radio", bounds: [72, 167, 82, 177], name: "Preferred contact", exportValue: "Phone" },
      { type: "radio", bounds: [72, 183, 82, 193], name: "Preferred contact", exportValue: "Post" },
    ]);
  });

  it("circles with their labels before them", () => {
    const got = detect([
      text(72, 100, "Married?"),
      text(150, 100, "Yes"), circle(175, 96, 5),
      text(210, 100, "No"), circle(230, 96, 5),
    ]);
    expectFields(got, [
      { type: "radio", bounds: [170, 91, 180, 101], name: "Married", exportValue: "Yes" },
      { type: "radio", bounds: [225, 91, 235, 101], name: "Married", exportValue: "No" },
    ]);
  });

  it("a filled circle and a large one are not radio buttons", () => {
    expect(detect([circle(77, 95, 3, 0.5, "f"), text(86, 99, "A point in a list")])).toEqual([]);
    expect(detect([circle(150, 150, 40), text(200, 154, "A drawing")])).toEqual([]);
  });
});

describe("signatures and dates", () => {
  it("a rule labelled as a signature is a signature field", () => {
    for (const label of ["Signature of applicant:", "Signed:", "SIGN HERE", "Signature"]) {
      const got = detect([text(72, 100, label), rule(190, 102, 400)]);
      expectFields(got, [{ type: "signature", bounds: [190, 88.5, 400, 102], name: cleanLabel(label) }]);
    }
  });

  it("a rule with (sign here) printed under it", () => {
    const got = detect([rule(72, 150, 272), text(72, 162, "(sign here)")]);
    expectFields(got, [{ type: "signature", bounds: [72, 136.5, 272, 150], name: "sign here" }]);
    expect(got[0].why).toBe('a line above "(sign here)"');
  });

  it("a box labelled as a signature", () => {
    const got = detect([text(72, 100, "Signature"), box(72, 106, 220, 50)]);
    expectFields(got, [{ type: "signature", bounds: [72.5, 106.5, 291.5, 155.5], name: "Signature" }]);
  });

  it("a label that is clearly a date gives a date format", () => {
    for (const label of ["Date:", "Date of birth:", "DOB", "D.O.B.:", "Date signed"]) {
      const got = detect([text(72, 100, label), rule(190, 102, 400)]);
      expect(got.length, label).toBe(1);
      expect(got[0].type, label).toBe("text");
      expect(got[0].props?.format, label).toEqual({ kind: "date", pattern: "yyyy-mm-dd" });
    }
  });

  it("a label that only mentions a date, or only looks like a signature, does not", () => {
    for (const label of ["Update:", "Date and place of issue:", "Candidate:", "Design:", "Assigned to:"]) {
      const got = detect([text(72, 100, label), rule(190, 102, 400)]);
      expectFields(got, [{ type: "text", bounds: [190, 88.5, 400, 102], name: cleanLabel(label) }]);
    }
  });
});

describe("names", () => {
  it("labels lose their numbering, colons, leaders and brackets", () => {
    expect(cleanLabel("1. Full name:")).toBe("Full name");
    expect(cleanLabel("(a) Surname ....")).toBe("Surname");
    expect(cleanLabel("2.1 Town or city :")).toBe("Town or city");
    expect(cleanLabel("b) Email___")).toBe("Email");
    expect(cleanLabel("(please print)")).toBe("please print");
    expect(cleanLabel("Existing member?")).toBe("Existing member");
    expect(cleanLabel("A levels")).toBe("A levels");
  });

  it("a numbered label, a long one, and two the same", () => {
    const long = "Name of the person to be told in an emergency";
    const got = detect([
      text(72, 100, "1. Name:"), rule(330, 102, 540),
      text(72, 130, long + ":"), rule(330, 132, 540),
      text(72, 160, "2. Name:"), rule(330, 162, 540),
      text(72, 190, "3. Name:"), rule(330, 192, 540),
    ]);
    expect(got.map((g) => g.props?.name)).toEqual(["Name", long.slice(0, 40).trim(), "Name 2", "Name 3"]);
    expect(got.map((g) => g.props?.tooltip)).toEqual(["Name", long, "Name", "Name"]);
    expect(got[1].props!.name!.length).toBeLessThanOrEqual(40);
  });

  it("a rule with no words near it has no name", () => {
    const got = detect([rule(72, 300, 272)]);
    expectFields(got, [{ type: "text", bounds: [72, 286.5, 272, 300] }]);
    expect(got[0].confidence).toBeLessThan(0.5);
  });

  it("a name the page's own fields already have is not given again", () => {
    const got = detect([text(72, 100, "Name:"), rule(120, 102, 320)], { widgets: [{ name: "Name", rect: [400, 400, 500, 420] }] });
    expectFields(got, [{ type: "text", bounds: [120, 88.5, 320, 102], name: "Name 2" }]);
  });
});

describe("decoration", () => {
  it("a rule across the page under a heading", () => {
    expect(detect([text(72, 80, "Application for membership", 18, "F2"), rule(72, 88, 540, 1), text(72, 120, "Please write clearly.")])).toEqual([]);
    expect(detect([text(72, 80, "Section 2", 10, "F2"), rule(72, 86, 540), text(72, 120, "Please write clearly.")])).toEqual([]);
  });

  it("a rule across the page that no words belong to", () => {
    expect(detect([text(72, 80, "Please write clearly."), rule(72, 200, 540), text(72, 300, "Thank you.")])).toEqual([]);
  });

  it("underlined text", () => {
    // "Important notice" is 76 wide.
    expect(detect([text(72, 100, "Important notice"), rule(72, 101.5, 148)])).toEqual([]);
    expect(detect([text(72, 100, "Important notice", 10, "F2"), filledRule(72, 102, 150)])).toEqual([]);
  });

  it("struck-out text", () => {
    expect(detect([text(72, 100, "No longer the case"), rule(72, 96.5, 156)])).toEqual([]);
  });

  it("a frame around the page", () => {
    const words = [text(72, 100, "Terms and conditions", 14, "F2"), text(72, 130, "These terms apply to every order.")];
    expect(detect([box(36, 36, 540, 720, 1.5), ...words])).toEqual([]);
    // The same frame as four lines that stop short of the corners.
    expect(detect([rule(40, 36, 572), rule(40, 756, 572), upright(36, 40, 752), upright(576, 40, 752), ...words])).toEqual([]);
  });

  it("two rules close together, and a thick one", () => {
    expect(detect([text(72, 100, "Total"), rule(120, 102, 320), rule(120, 104.5, 320)])).toEqual([]);
    expect(detect([text(72, 100, "Total"), rule(120, 104, 320, 3)])).toEqual([]);
  });

  it("a frame does not hide the fields inside it", () => {
    const got = detect([box(36, 36, 540, 720, 1.5), text(72, 100, "Name:"), rule(120, 102, 320)]);
    expectFields(got, [{ type: "text", bounds: [120, 88.5, 320, 102], name: "Name" }]);
  });
});

// ---- A whole form --------------------------------------------------------------

const applicationForm = [
  text(72, 80, "Application for membership", 18, "F2"),
  rule(72, 88, 540, 1),
  text(72, 130, "Full name:"), rule(150, 132, 400),
  text(72, 160, "Address:"), rule(150, 162, 540), rule(150, 186, 540),
  text(72, 216, "Date of birth:"), rule(150, 218, 300),
  text(330, 216, "Postcode:"), ...Array.from({ length: 6 }, (_, i) => box(390 + 16 * i, 202, 16, 18)),
  text(72, 250, "Contact me by:"),
  box(170, 241, 10, 10), text(184, 250, "Email"),
  box(240, 241, 10, 10), text(254, 250, "Post"),
  text(72, 280, "Existing member?"),
  circle(180, 276, 5), text(189, 280, "Yes"),
  circle(230, 276, 5), text(239, 280, "No"),
  ...grid([72, 232, 392, 540], [310, 330, 350, 370]),
  text(76, 324, "Referee"), text(236, 324, "Phone"), text(396, 324, "Relationship"),
  text(76, 344, "First referee"),
  text(76, 364, "Second referee"), text(396, 364, "Colleague"),
  text(72, 430, "Signature:"), rule(130, 432, 330),
  text(350, 430, "Date:"), rule(385, 432, 540),
];
/** What it should give, in page space when the page is neither turned nor cropped. */
const applicationFields: Want[] = [
  { type: "text", bounds: [150, 118.5, 400, 132], name: "Full name" },
  { type: "text", bounds: [150, 148.5, 540, 162], name: "Address" },
  { type: "text", bounds: [150, 172.5, 540, 186], name: "Address 2" },
  { type: "text", bounds: [150, 204.5, 300, 218], name: "Date of birth", date: true },
  { type: "text", bounds: [390, 202, 486, 220], name: "Postcode", comb: true, maxLength: 6 },
  { type: "checkbox", bounds: [170, 241, 180, 251], name: "Email" },
  { type: "checkbox", bounds: [240, 241, 250, 251], name: "Post" },
  { type: "radio", bounds: [175, 271, 185, 281], name: "Existing member", exportValue: "Yes" },
  { type: "radio", bounds: [225, 271, 235, 281], name: "Existing member", exportValue: "No" },
  { type: "text", bounds: [232, 330, 392, 350], name: "First referee Phone" },
  { type: "text", bounds: [392, 330, 540, 350], name: "First referee Relationship" },
  { type: "text", bounds: [232, 350, 392, 370], name: "Second referee Phone" },
  { type: "signature", bounds: [130, 418.5, 330, 432], name: "Signature" },
  { type: "text", bounds: [385, 418.5, 540, 432], name: "Date", date: true },
];

describe("an application form", () => {
  it("gives every field, in reading order", () => {
    const got = detect(applicationForm);
    expectFields(got, applicationFields);
    expectApart(got);
  });

  it("on a page turned a quarter, in the page's space as shown", () => {
    const d = build(applicationForm, { rotate: 90 });
    const page = d.loadPage(0);
    expect(page.getBounds()).toEqual([0, 0, HEIGHT, WIDTH]);
    // Turned clockwise, the top-left corner goes to the top-right: (x, y) is shown at (792 - y, x).
    const turned = applicationFields.map((f) => ({
      ...f,
      bounds: [HEIGHT - f.bounds[3], f.bounds[0], HEIGHT - f.bounds[1], f.bounds[2]] as Rect,
      // The text reads downwards: a quarter turn clockwise, which is 270 counted anticlockwise.
      rotation: 270,
    }));
    const got = detectFields(d, 0);
    expectFields(got, turned);
    expectApart(got);
  });

  it("on a page with a crop box away from the corner", () => {
    // 30 points off the left and 20 off the top (792 - 772).
    const d = build(applicationForm, { crop: [30, 40, 600, 772] });
    expect(d.loadPage(0).getBounds()).toEqual([0, 0, 570, 732]);
    const moved = applicationFields.map((f) => ({
      ...f,
      bounds: [f.bounds[0] - 30, f.bounds[1] - 20, f.bounds[2] - 30, f.bounds[3] - 20] as Rect,
    }));
    expectFields(detectFields(d, 0), moved);
  });

  it("turned and cropped at once", () => {
    const d = build(applicationForm, { rotate: 90, crop: [30, 40, 600, 772] });
    expect(d.loadPage(0).getBounds()).toEqual([0, 0, 732, 570]);
    const turned = applicationFields.map((f) => {
      const b = [f.bounds[0] - 30, f.bounds[1] - 20, f.bounds[2] - 30, f.bounds[3] - 20];
      return { ...f, bounds: [732 - b[3], b[0], 732 - b[1], b[2]] as Rect, rotation: 270 };
    });
    expectFields(detectFields(d, 0), turned);
  });

  it("leaves out the line that already has a field over it", () => {
    // Over the "Full name" line: 132 from the top is 660 from the bottom.
    const got = detect(applicationForm, { widgets: [{ name: "fullname", rect: [150, 660, 400, 674] }] });
    expectFields(got, applicationFields.filter((f) => f.name !== "Full name"));
  });

  it("reads only the page's own content, not what annotations draw", () => {
    const d = build(applicationForm);
    const before = detectFields(d, 0);
    const page = d.loadPage(0);
    // A rectangle drawn as a comment would be an empty box to write in, were it read.
    const square = page.createAnnotation("Square");
    square.setRect([140, 500, 340, 520]);
    square.setColor([0, 0, 0]);
    square.update();
    let drawn = 0;
    const counter = new mupdf.Device({ strokePath: () => void drawn++ });
    page.runPageAnnots(counter, [1, 0, 0, 1, 0, 0]);
    counter.close();
    expect(drawn).toBeGreaterThan(0);
    expect(detectFields(d, 0)).toEqual(before);
  });
});

describe("the sample documents", () => {
  for (const name of ["sample.pdf", "tier1.pdf", "form.pdf"]) {
    it(name + " is read without error, and nothing is put over a field", () => {
      const d = new mupdf.PDFDocument(fixture(name));
      let found = 0;
      for (let i = 0; i < d.countPages(); i++) {
        const got = detectFields(d, i);
        found += got.length;
        expectApart(got);
        const page = d.loadPage(i);
        const [, , width, height] = page.getBounds();
        const widgets = page.getWidgets().map((w) => w.getBounds() as Rect);
        for (const g of got) {
          expect(g.bounds[0] >= -1 && g.bounds[1] >= -1 && g.bounds[2] <= width + 1 && g.bounds[3] <= height + 1, name + " page " + i).toBe(true);
          for (const w of widgets) expect(touches(g.bounds, w), name + " page " + i + ": " + JSON.stringify(g)).toBe(false);
        }
      }
      console.log(name + ": " + d.countPages() + " pages, " + found + " proposals");
    });
  }

  it("form.pdf: its drawn fields are not taken for boxes", () => {
    const d = new mupdf.PDFDocument(fixture("form.pdf"));
    expect(d.loadPage(0).getWidgets().length).toBeGreaterThan(0);
    expect(detectFields(d, 0)).toEqual([]);
  });
});

describe("speed", () => {
  it("a page of 5,000 path segments and 300 words", () => {
    const content: string[] = [];
    let segments = 0;
    // A table of 300 cells drawn one by one, a word in each: 1,200 segments.
    for (let row = 0; row < 30; row++) {
      for (let col = 0; col < 10; col++) {
        content.push(box(56 + 50 * col, 40 + 14 * row, 50, 14), text(60 + 50 * col, 51 + 14 * row, "w" + (row * 10 + col), 8));
        segments += 4;
      }
    }
    // 800 rules too short to write on, 500 small boxes (2,000 segments) and 1,000 slanted lines.
    for (let i = 0; i < 800; i++, segments++) content.push(rule(56 + 12.5 * (i % 40), 480 + 5 * Math.floor(i / 40), 64 + 12.5 * (i % 40)));
    for (let i = 0; i < 500; i++, segments += 4) content.push(box(56 + 10 * (i % 50), 590 + 8 * Math.floor(i / 50), 7, 4));
    for (let i = 0; i < 1000; i++, segments++) {
      const [x, y] = [56 + 5 * (i % 100), 690 + 8 * Math.floor(i / 100)];
      content.push("0.3 w " + x + " " + (HEIGHT - y) + " m " + (x + 4) + " " + (HEIGHT - y - 6) + " l S");
    }
    expect(segments).toBe(5000);
    const d = new mupdf.PDFDocument(build(content).saveToBuffer("").asUint8Array().slice());
    detectFields(d, 0);
    const times: number[] = [];
    let got: FieldProposal[] = [];
    for (let run = 0; run < 7; run++) {
      const start = performance.now();
      got = detectFields(d, 0);
      times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    console.log("detectFields, 5,000 segments and 300 words: median " + times[3].toFixed(1) + " ms, fastest " + times[0].toFixed(1) + " ms, slowest " + times[6].toFixed(1) + " ms; " + got.length + " proposals");
    expect(got).toEqual([]);
    // The aim is under 100 ms; the limit here allows for a busy machine.
    expect(times[3]).toBeLessThan(500);
  });
});
