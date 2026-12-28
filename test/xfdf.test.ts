import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { exportFdf, exportXfdf, importFdf, importXfdf } from "../src/engine/xfdf";
import { mupdf, validatePdf } from "./helpers";

type Doc = InstanceType<typeof mupdf.PDFDocument>;
type Obj = ReturnType<Doc["newNull"]>;

const open = (bytes: Uint8Array): Doc => mupdf.Document.openDocument(bytes, "application/pdf").asPDF()!;
const save = (doc: Doc): Uint8Array => doc.saveToBuffer("").asUint8Array().slice();
const latin = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));

/** Three blank pages: an ordinary one, a turned one and a cropped one. */
function blankPdf(): Uint8Array {
  const d = new mupdf.PDFDocument();
  d.insertPage(-1, d.addPage([0, 0, 612, 792], 0, {}, ""));
  d.insertPage(-1, d.addPage([0, 0, 612, 792], 90, {}, ""));
  d.insertPage(-1, d.addPage([0, 0, 612, 792], 0, {}, ""));
  const crop = d.newArray();
  for (const n of [36, 36, 576, 756]) crop.push(d.newInteger(n));
  d.findPage(2).put("CropBox", crop);
  return save(d);
}

/** A value of an annotation dictionary as plain data, numbers rounded so tiny differences do not count. */
function plain(o: Obj): unknown {
  if (o.isNumber()) return Math.round(o.asNumber() * 100) / 100;
  if (o.isName()) return "/" + o.asName();
  if (o.isString()) return o.asString();
  if (o.isBoolean()) return o.asBoolean();
  if (o.isArray()) return Array.from({ length: o.length }, (_, i) => plain(o.get(i)));
  return null;
}

const KEYS = [
  "Subtype", "Rect", "NM", "C", "IC", "CA", "F", "T", "Subj", "Contents", "M", "CreationDate", "QuadPoints", "L", "LE", "LL",
  "LLE", "LLO", "Cap", "CP", "CO", "Vertices", "InkList", "CL", "DA", "DS", "Q", "IT", "RD", "Name", "RT", "State",
  "StateModel", "Open", "Sy", "Rotate", "RC", "OverlayText",
];

/** Every annotation of a document (not pop-ups or widgets), by name. */
function snapshot(doc: Doc): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (let page = 0; page < doc.countPages(); page++) {
    const annots = doc.findPage(page).get("Annots");
    if (!annots.isArray()) continue;
    for (let i = 0; i < annots.length; i++) {
      const a = annots.get(i);
      const subtype = a.get("Subtype").asName();
      if (subtype === "Popup" || subtype === "Widget") continue;
      const entry: Record<string, unknown> = { page };
      for (const key of KEYS) {
        const v = a.get(key);
        if (!v.isNull()) entry[key] = plain(v);
      }
      for (const [key, sub] of [["BS", "W"], ["BS", "S"], ["BE", "S"], ["BE", "I"], ["Popup", "Rect"], ["IRT", "NM"]]) {
        const v = a.get(key, sub);
        if (!v.isNull()) entry[key + "." + sub] = plain(v);
      }
      entry.drawn = !a.get("AP", "N").isNull();
      out[entry.NM as string] = entry;
    }
  }
  return out;
}

function pagePixels(doc: Doc, index: number): Uint8Array {
  const page = doc.loadPage(index);
  const pixmap = page.toPixmap([1, 0, 0, 1, 0, 0], mupdf.ColorSpace.DeviceRGB, false, true);
  const out = new Uint8Array(pixmap.getPixels());
  pixmap.destroy();
  page.destroy();
  return out;
}

const WHEN = new Date("2026-03-04T05:06:07Z");
const quads = (y: number) => [[72, y, 200, y, 72, y + 14, 200, y + 14] as [number, number, number, number, number, number, number, number]];

const ALL_NAMES = [
  "text", "highlight", "underline", "strikeout", "squiggly", "freetext", "callout", "line", "square", "circle", "polygon",
  "polyline", "ink", "caret", "stamp", "image-stamp", "file", "redact", "reply", "grouped",
];

/** A document with one of each kind, made the way the editor makes them: MuPDF's setters, in page space. */
function annotatedPdf(): Uint8Array {
  const d = open(blankPdf());
  const add = (index: number, type: Parameters<ReturnType<Doc["loadPage"]>["createAnnotation"]>[0], name: string, set: (a: ReturnType<ReturnType<Doc["loadPage"]>["createAnnotation"]>) => void) => {
    const page = d.loadPage(index);
    const a = page.createAnnotation(type);
    a.getObject().put("NM", d.newString(name));
    set(a);
    a.update();
    const object = a.getObject();
    a.destroy();
    page.destroy();
    return object;
  };
  const note = add(0, "Text", "text", (a) => {
    a.setRect([40, 40, 60, 60]);
    a.setContents("A note <with> & \"odd\" characters\nand a second line: é 漢");
    a.setColor([1, 1, 0]);
    a.setAuthor("Reviewer One");
    a.getObject().put("Subj", d.newString("Sticky"));
    a.setModificationDate(WHEN);
    a.getObject().put("CreationDate", d.newString("D:20260304050607+01'00'"));
    a.setOpacity(0.5);
    a.setPopup([300, 40, 450, 140]);
  });
  add(0, "Highlight", "highlight", (a) => (a.setQuadPoints(quads(100)), a.setColor([1, 1, 0])));
  add(0, "Underline", "underline", (a) => (a.setQuadPoints(quads(130)), a.setColor([0, 1, 0])));
  add(0, "StrikeOut", "strikeout", (a) => (a.setQuadPoints(quads(160)), a.setColor([1, 0, 0])));
  add(0, "Squiggly", "squiggly", (a) => (a.setQuadPoints(quads(190)), a.setColor([0, 0, 1])));
  add(0, "FreeText", "freetext", (a) => {
    a.setRect([72, 220, 272, 260]);
    a.setContents("Typed on the page");
    a.setDefaultAppearance("Helv", 14, [1, 0, 0]);
    a.setQuadding(1);
  });
  add(0, "FreeText", "callout", (a) => {
    a.setIntent("FreeTextCallout");
    a.setRect([300, 220, 450, 260]);
    a.setContents("Look here");
    a.setDefaultAppearance("Helv", 12, [0, 0, 0]);
    a.setCalloutStyle("OpenArrow");
    a.setCalloutLine([[250, 300], [280, 240], [300, 240]]);
  });
  add(0, "Line", "line", (a) => {
    a.setLine([72, 320], [272, 340]);
    a.setLineEndingStyles("Circle", "ClosedArrow");
    a.setColor([0, 0, 1]);
    a.setInteriorColor([0, 1, 1]);
    a.setBorderWidth(2);
    a.setLineLeader(12);
    a.setLineLeaderExtension(4);
    a.setLineLeaderOffset(2);
    a.setLineCaption(true);
    a.setContents("12 cm");
  });
  add(1, "Square", "square", (a) => {
    a.setRect([72, 72, 200, 150]);
    a.setColor([1, 0, 0]);
    a.setInteriorColor([1, 1, 1]);
    a.setBorderWidth(3);
    a.setBorderStyle("Dashed");
    a.setBorderDashPattern([3, 2]);
  });
  add(1, "Circle", "circle", (a) => {
    a.setRect([250, 72, 350, 150]);
    a.setColor([0, 1, 0]);
    a.setBorderWidth(1);
    a.setBorderEffect("Cloudy");
    a.setBorderEffectIntensity(2);
  });
  add(1, "Polygon", "polygon", (a) => (a.setVertices([[72, 200], [200, 200], [136, 280]]), a.setColor([1, 0, 1]), a.setBorderWidth(2)));
  add(1, "PolyLine", "polyline", (a) => {
    a.setVertices([[250, 200], [300, 280], [350, 200]]);
    a.setLineEndingStyles("None", "OpenArrow");
    a.setColor([0, 0, 0]);
  });
  add(1, "Ink", "ink", (a) => {
    a.setInkList([[[72, 320], [100, 350], [130, 320]], [[140, 320], [160, 340]]]);
    a.setColor([0, 0, 1]);
    a.setBorderWidth(2);
  });
  add(2, "Caret", "caret", (a) => (a.setRect([72, 72, 92, 92]), a.setColor([0, 0, 1])));
  add(2, "Stamp", "stamp", (a) => (a.setRect([72, 120, 262, 170]), a.setIcon("Approved")));
  add(2, "Stamp", "image-stamp", (a) => {
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 40, 20], false);
    pixmap.clear(90);
    const image = new mupdf.Image(pixmap.asPNG());
    a.setRect([72, 200, 232, 280]);
    a.setStampImage(image);
    image.destroy();
    pixmap.destroy();
  });
  add(2, "FileAttachment", "file", (a) => {
    a.setRect([72, 320, 92, 340]);
    a.setContents("The figures");
    a.setFileSpec(d.addEmbeddedFile("figures.csv", "text/csv", new TextEncoder().encode("a,b\n1,2\n"), WHEN, WHEN, true));
  });
  add(2, "Redact", "redact", (a) => a.setRect([72, 400, 200, 420]));
  const reply = add(0, "Text", "reply", (a) => {
    a.setRect([40, 40, 60, 60]);
    a.setContents("Agreed");
    a.setAuthor("Reviewer Two");
  });
  reply.put("IRT", note);
  const grouped = add(0, "StrikeOut", "grouped", (a) => a.setQuadPoints(quads(400)));
  grouped.put("IRT", note);
  grouped.put("RT", d.newName("Group"));
  return save(d);
}

describe("round trips", () => {
  const original = annotatedPdf();
  const want = snapshot(open(original));

  for (const format of ["XFDF", "FDF"] as const) {
    describe(format, () => {
      const source = open(original);
      const data = format === "XFDF" ? exportXfdf(source, { fileName: "a.pdf" }) : exportFdf(source);
      const load = (doc: Doc) => (typeof data === "string" ? importXfdf(doc, data) : importFdf(doc, data));
      const target = open(blankPdf());
      const result = load(target);
      const reopened = open(save(target));
      const got = snapshot(reopened);

      it("brings every annotation across", () => {
        expect(result).toEqual({ added: ALL_NAMES.length, fieldsSet: 0, skipped: [] });
        expect(Object.keys(got).sort()).toEqual([...ALL_NAMES].sort());
        expect(Object.keys(want).sort()).toEqual([...ALL_NAMES].sort());
      });

      it.each(ALL_NAMES)("keeps %s as it was", (name) => {
        expect(got[name]).toEqual(want[name]);
      });

      it("draws the pages the same", () => {
        const before = open(original);
        for (let i = 0; i < 3; i++) {
          const a = pagePixels(before, i);
          const b = pagePixels(reopened, i);
          let different = 0;
          for (let k = 0; k < a.length; k++) if (Math.abs(a[k] - b[k]) > 8) different++;
          expect({ page: i, different: different > a.length * 0.001 ? different : 0 }).toEqual({ page: i, different: 0 });
        }
        expect(() => validatePdf(save(target))).not.toThrow();
      });

      it("carries the attached file", () => {
        const annots = reopened.findPage(2).get("Annots");
        const file = Array.from({ length: annots.length }, (_, i) => annots.get(i)).find((a) => a.get("Subtype").asName() === "FileAttachment")!;
        expect(file.get("FS", "UF").asString()).toBe("figures.csv");
        expect(new TextDecoder().decode(file.get("FS", "EF", "F").readStream().asUint8Array())).toBe("a,b\n1,2\n");
      });

      it("replaces annotations of the same name and keeps replies attached", () => {
        const doc = open(original);
        expect(load(doc)).toEqual({ added: ALL_NAMES.length, fieldsSet: 0, skipped: [] });
        const twice = open(save(doc));
        expect(snapshot(twice)).toEqual(want);
        const count = (d: Doc) => [0, 1, 2].map((i) => d.findPage(i).get("Annots").length);
        expect(count(twice)).toEqual(count(open(original)));
      });
    });
  }

  it("writes PDF user space, whatever the page's rotation", () => {
    const doc = open(original);
    const xml = exportXfdf(doc);
    const rect = doc.findPage(1).get("Annots").get(0).get("Rect");
    const values = /<square page="1" rect="([^"]+)"/.exec(xml)![1].split(",").map(Number);
    values.forEach((v, i) => expect(v).toBeCloseTo(rect.get(i).asNumber(), 3));
  });

  it("repoints a reply that is only in the document when its parent is replaced", () => {
    const doc = open(original);
    importXfdf(doc, '<xfdf><annots><text page="0" name="text" rect="1,1,21,21"><contents>new</contents></text></annots></xfdf>');
    const got = snapshot(doc);
    expect(got.text.Contents).toBe("new");
    expect(got.reply["IRT.NM"]).toBe("text");
    const annots = doc.findPage(0).get("Annots");
    const all = Array.from({ length: annots.length }, (_, i) => annots.get(i));
    const byName = (n: string) => all.find((a) => a.get("NM").isString() && a.get("NM").asString() === n)!;
    expect(byName("reply").get("IRT").asIndirect()).toBe(byName("text").asIndirect());
  });

  it("does not duplicate an annotation that has no name", () => {
    const d = open(blankPdf());
    const page = d.loadPage(0);
    const a = page.createAnnotation("Square");
    a.setRect([10, 10, 50, 50]);
    a.update();
    a.getObject().delete("NM");
    const xml = exportXfdf(d);
    importXfdf(d, xml);
    expect(d.findPage(0).get("Annots").length).toBe(1);
  });
});

/** XFDF laid out as Acrobat writes it, one element of each kind. */
const ACROBAT = '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<xfdf xmlns="http://ns.adobe.com/xfdf/" xml:space="preserve">\n<annots>\n' +
  '<text color="#FFFF00" creationdate="D:20260101120000-05\'00\'" date="D:20260101120100-05\'00\'" flags="print,nozoom,norotate" icon="Comment" name="t1" page="0" rect="100,700,120,718" subject="Sticky Note" title="Ann">' +
  "<contents-richtext><body xmlns=\"http://www.w3.org/1999/xhtml\" xmlns:xfa=\"http://www.xfa.org/schema/xfa-data/1.0/\" xfa:APIVersion=\"Acrobat:11.0.0\"><p>Please <b>check</b> this &amp; that</p></body></contents-richtext>" +
  '<popup flags="print,nozoom,norotate" open="no" page="0" rect="612,600,792,718"/></text>\n' +
  '<text color="#FFFF00" flags="hidden,print,nozoom,norotate" inreplyto="t1" name="s1" page="0" rect="100,700,120,718" state="Accepted" statemodel="Review" title="Bo"><contents>Accepted by Bo</contents></text>\n' +
  '<highlight color="#FFD100" coords="72,650,200,650,72,636,200,636" flags="print" name="h1" opacity="0.4" page="0" rect="70,635,202,651" title="Ann"/>\n' +
  '<underline color="#00FF00" coords="72,620,200,620,72,606,200,606" name="u1" page="0" rect="70,605,202,621"/>\n' +
  '<strikeout color="#FF0000" coords="72,590,200,590,72,576,200,576" IT="StrikeOutTextEdit" name="so1" page="0" rect="70,575,202,591"/>\n' +
  '<caret color="#0000FF" fringe="0.5,0.5,0.5,0.5" inreplyto="so1" replyType="group" IT="Replace" name="c1" page="0" rect="196,572,206,582" symbol="paragraph"><contents>replacement</contents></caret>\n' +
  '<squiggly color="#FF00FF" coords="72,560,200,560,72,546,200,546" name="sq1" page="0" rect="70,545,202,561"/>\n' +
  '<freetext color="#FFFFFF" flags="print" justification="centered" name="f1" page="0" rect="72,480,272,520" width="1"><contents>Typed text</contents><defaultappearance>1 0 0 rg /Helv 12 Tf</defaultappearance><defaultstyle>font: Helvetica,sans-serif 12.0pt; text-align:center; color:#FF0000</defaultstyle></freetext>\n' +
  '<freetext IT="FreeTextCallout" callout="300,400,340,440,360,440" head="OpenArrow" name="f2" page="0" rect="298,398,500,470" fringe="62,0,0,0" width="1"><contents>Callout</contents><defaultappearance>0 0 0 rg /Helv 10 Tf</defaultappearance></freetext>\n' +
  '<line color="#0000FF" interior-color="#00FFFF" start="72,360" end="272,380" head="OpenArrow" tail="ClosedArrow" leaderLength="10" leaderExtend="3" leaderOffset="1" caption="yes" caption-style="Top" IT="LineDimension" name="l1" page="0" rect="60,340,285,400" width="2"><contents>7 m</contents></line>\n' +
  '<square color="#FF0000" interior-color="#FFFFFF" style="dash" dashes="3,3" width="2" name="q1" page="1" rect="72,72,200,150"/>\n' +
  '<circle color="#00FF00" style="cloudy" intensity="2" width="1" name="o1" page="1" rect="250,72,350,150" fringe="9,9,9,9"/>\n' +
  '<polygon color="#FF00FF" width="1" name="pg1" page="1" rect="71,199,201,281"><vertices>72,200;200,200;136,280</vertices></polygon>\n' +
  '<polyline color="#000000" head="None" tail="OpenArrow" width="1" name="pl1" page="1" rect="240,190,360,290"><vertices>250,200;300,280;350,200</vertices></polyline>\n' +
  '<ink color="#0000FF" width="2" name="i1" page="1" rect="70,318,162,352"><inklist><gesture>72,320;100,350;130,320</gesture><gesture>140,320;160,340</gesture></inklist></ink>\n' +
  '<stamp icon="Approved" name="st1" page="2" rect="72,600,262,650" rotation="0"/>\n' +
  '<fileattachment file="notes.txt" icon="PushPin" name="fa1" page="2" rect="72,500,92,520"><contents>Notes</contents><data MODE="filtered" encoding="hex" length="3">616263</data></fileattachment>\n' +
  '<redact coords="72,400,200,400,72,386,200,386" interior-color="#000000" overlay-text="removed" name="r1" page="2" rect="72,386,200,400"/>\n' +
  '</annots>\n<f href="sample.pdf"/>\n<ids original="00" modified="11"/>\n</xfdf>\n';

describe("XFDF from another program", () => {
  const doc = open(blankPdf());
  const result = importXfdf(doc, ACROBAT);
  const got = snapshot(open(save(doc)));

  it("imports every kind, and draws it", () => {
    expect(result).toEqual({ added: 18, fieldsSet: 0, skipped: [] });
    expect(Object.values(got).filter((a) => !a.drawn)).toEqual([]);
  });

  it("reads the common attributes", () => {
    expect(got.t1).toMatchObject({
      page: 0, Subtype: "/Text", Rect: [100, 700, 118, 718], C: [1, 1, 0], F: 28, T: "Ann", Subj: "Sticky Note",
      M: "D:20260101120100-05'00'", CreationDate: "D:20260101120000-05'00'", Name: "/Comment",
      Contents: "Please check this & that", "Popup.Rect": [612, 600, 792, 718],
    });
    expect(got.t1.RC).toContain("<p>Please <b>check</b> this &amp; that</p>");
    expect(got.h1).toMatchObject({ CA: 0.4, QuadPoints: [72, 650, 200, 650, 72, 636, 200, 636] });
  });

  it("joins replies and groups", () => {
    expect(got.s1).toMatchObject({ "IRT.NM": "t1", State: "Accepted", StateModel: "Review" });
    expect(got.s1.RT).toBeUndefined();
    expect(got.c1).toMatchObject({ "IRT.NM": "so1", RT: "/Group", Sy: "/P", IT: "/Replace" });
  });

  it("reads each kind's own geometry and styles", () => {
    expect(got.l1).toMatchObject({ L: [72, 360, 272, 380], LE: ["/OpenArrow", "/ClosedArrow"], LL: 10, LLE: 3, LLO: 1, Cap: true, CP: "/Top", IT: "/LineDimension", "BS.W": 2, IC: [0, 1, 1] });
    expect(got.f1).toMatchObject({ Q: 1, DA: "1 0 0 rg /Helv 12 Tf", C: [1, 1, 1] });
    expect(got.f2).toMatchObject({ CL: [300, 400, 340, 440, 360, 440], LE: "/OpenArrow", IT: "/FreeTextCallout" });
    expect(got.q1).toMatchObject({ "BS.S": "/D", "BS.W": 2 });
    expect(got.o1).toMatchObject({ "BE.S": "/C", "BE.I": 2 });
    expect(got.pg1.Vertices).toEqual([72, 200, 200, 200, 136, 280]);
    expect(got.pl1.LE).toEqual(["/None", "/OpenArrow"]);
    expect(got.i1.InkList).toEqual([[72, 320, 100, 350, 130, 320], [140, 320, 160, 340]]);
    expect(got.st1.Name).toBe("/Approved");
    expect(got.r1.OverlayText).toBe("removed");
  });

  it.each(["XFDF", "FDF"])("passes all of it on again through %s", (format) => {
    const first = open(save(doc));
    const second = open(blankPdf());
    const again = format === "XFDF" ? importXfdf(second, exportXfdf(first)) : importFdf(second, exportFdf(first));
    expect(again).toEqual({ added: 18, fieldsSet: 0, skipped: [] });
    expect(snapshot(open(save(second)))).toEqual(got);
  });

  it("reads an appearance with plain-text drawing instructions", () => {
    const appearance = '<DICT KEY="AP"><STREAM KEY="N"><ARRAY KEY="BBox"><FIXED VAL="0"/><FIXED VAL="0"/><INT VAL="10"/><INT VAL="10"/></ARRAY><NAME KEY="Subtype" VAL="Form"/><DATA MODE="FILTERED" ENCODING="ASCII">1 0 0 rg 0 0 10 10 re f</DATA></STREAM></DICT>';
    const d = open(blankPdf());
    const out = importXfdf(d, '<xfdf><annots><stamp page="0" rect="0,0,100,100"><appearance>' + btoa(appearance) + "</appearance></stamp></annots></xfdf>");
    expect(out.skipped).toEqual([]);
    const pixels = pagePixels(open(save(d)), 0);
    const at = (792 - 50) * 612 * 3 + 50 * 3;
    expect([...pixels.slice(at, at + 3)]).toEqual([255, 0, 0]);
  });

  it("notes what it cannot use and carries on", () => {
    const d = open(blankPdf());
    const out = importXfdf(
      d,
      '<xfdf><annots><sound page="0" rect="0,0,1,1"/><square page="9" rect="0,0,1,1" name="far"/><square page="-1" rect="0,0,1,1"/>' +
        '<square page="0"/><line page="0" rect="0,0,1,1"/><highlight page="0" rect="0,0,1,1" coords="1,2,3"/>' +
        '<square page="0" rect="10,10,50,50" name="ok" inreplyto="nobody"><surprise/></square><stamp page="0" rect="0,0,9,9"><appearance>!!!</appearance></stamp></annots><odd/></xfdf>',
    );
    expect(out.added).toBe(2);
    const notes = out.skipped.join("\n");
    for (const text of ["<sound>", "page 9", "page -1", "rect", "start", "coords", "<surprise>", "nobody", "<odd>", "Appearance of"]) expect(notes).toContain(text);
    expect(out.skipped).toHaveLength(10);
  });
});

describe("hostile and broken input", () => {
  const refused = (xml: string, why: RegExp) => {
    const d = open(blankPdf());
    const started = performance.now();
    expect(() => importXfdf(d, xml)).toThrow(why);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(snapshot(d)).toEqual({});
  };

  it.each([
    "", "not xml", "<xfdf>", "<xfdf></annots>", "<xfdf><a></b></xfdf>", "<xfdf a=1></xfdf>", '<xfdf a="1" a="2"/>',
    "<xfdf/><xfdf/>", "<xfdf>&unknown;</xfdf>", "<xfdf>a & b</xfdf>", "<xfdf><!-- </xfdf>", '<xfdf a="<"/>',
    '<xfdf><annots><square page="0" rect="0,0,9,9"/></annots></xfdf>trailing',
  ])("refuses malformed XML %j", (xml) => refused(xml, /The XML is not correct|XFDF/));

  it("refuses a DOCTYPE, external entities and an entity bomb", () => {
    refused('<!DOCTYPE xfdf SYSTEM "file:///etc/passwd"><xfdf/>', /DOCTYPE/);
    let bomb = '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a0 "aaaaaaaaaa">';
    for (let i = 1; i < 10; i++) bomb += "<!ENTITY a" + i + ' "' + ("&a" + (i - 1) + ";").repeat(10) + '">';
    refused(bomb + "]><xfdf>&a9;</xfdf>", /DOCTYPE/);
  });

  it("refuses input that is too large, too deep or too crowded", () => {
    refused("<xfdf>" + " ".repeat(50 * 1024 * 1024) + "</xfdf>", /too large/);
    refused("<a>".repeat(100_000), /too many levels of elements/);
    refused("<xfdf>" + "<a/>".repeat(1_000_000) + "</xfdf>", /too many/);
  });

  it("reads long streams in FDF whole", () => {
    const drawing = "0 0 m 1 1 l S\n".repeat(1500);
    const fdf =
      "%FDF-1.2\n1 0 obj\n<</FDF<</Annots[2 0 R]>>>>\nendobj\n2 0 obj\n<</Type/Annot/Subtype/Square/Page 0/NM(a)/Rect[0 0 9 9]/AP<</N 3 0 R>>>>\nendobj\n" +
      "3 0 obj\n<</Type/XObject/Subtype/Form/BBox[0 0 9 9]/Length " + drawing.length + ">>\nstream\n" + drawing + "\nendstream\nendobj\ntrailer\n<</Root 1 0 R>>\n%%EOF\n";
    const d = open(blankPdf());
    expect(importFdf(d, latin(fdf)).added).toBe(1);
    expect(d.findPage(0).get("Annots").get(0).get("AP", "N").readStream().asString()).toBe(drawing);
  });

  it("refuses a file that is not FDF", () => {
    const d = open(blankPdf());
    expect(() => importFdf(d, latin("hello"))).toThrow("not an FDF file");
    expect(() => importFdf(d, latin("%FDF-1.2\nrubbish"))).toThrow();
    expect(snapshot(d)).toEqual({});
  });
});

describe("FDF from another program", () => {
  it("imports annotations and leaves their actions behind", () => {
    const fdf =
      "%FDF-1.2\n1 0 obj\n<</FDF<</Annots[2 0 R 3 0 R 4 0 R]>>>>\nendobj\n" +
      "2 0 obj\n<</Type/Annot/Subtype/Square/Page 0/NM(a)/Rect[10 10 90 90]/C[1 0 0]/A<</S/JavaScript/JS(app.alert\\(1\\))>>>>\nendobj\n" +
      "3 0 obj\n<</Type/Annot/Subtype/Text/Page 1/NM(b)/IRT(a)/Rect[10 10 30 30]/Contents(reply)>>\nendobj\n" +
      "4 0 obj\n<</Type/Annot/Subtype/Link/Page 0/Rect[0 0 1 1]>>\nendobj\ntrailer\n<</Root 1 0 R>>\n%%EOF\n";
    const d = open(blankPdf());
    const out = importFdf(d, latin(fdf));
    expect(out.added).toBe(2);
    expect(out.skipped).toEqual(['Comment 3: the program does not support the kind "Link"']);
    const got = snapshot(d);
    expect(got.a.drawn).toBe(true);
    expect(got.b["IRT.NM"]).toBe("a");
    expect(d.findPage(0).get("Annots").get(0).get("A").isNull()).toBe(true);
  });
});

/** A one-page form: text (one nested name), check box, two radio buttons, a drop-down and a list. */
function formPdf(): Uint8Array {
  const d = open(blankPdf());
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
  const page = d.findPage(0);
  const annots = d.newArray();
  page.put("Annots", annots);
  const fields = d.newArray();
  let y = 700;
  const widget = (entries: Record<string, Obj | number>) => {
    y -= 40;
    const w = d.addObject(dict({ Type: N("Annot"), Subtype: N("Widget"), Rect: arr(72, y, 272, y + 20), P: page, F: 4, DA: S("/Helv 12 Tf 0 g"), ...entries }));
    annots.push(w);
    return w;
  };
  const states = (on: string) => {
    const blank = () => d.addStream("", dict({ Type: N("XObject"), Subtype: N("Form"), BBox: arr(0, 0, 20, 20) }));
    return dict({ N: dict({ [on]: blank(), Off: blank() }) });
  };
  fields.push(widget({ FT: N("Tx"), T: S("name") }));
  const address = d.addObject(dict({ T: S("address") }));
  const city = widget({ FT: N("Tx"), T: S("city"), Parent: address });
  address.put("Kids", arr(city));
  fields.push(address);
  fields.push(widget({ FT: N("Btn"), T: S("agree"), V: N("Off"), AS: N("Off"), AP: states("Yes") }));
  const radio = d.addObject(dict({ FT: N("Btn"), T: S("size"), Ff: 1 << 15, V: N("Off"), Opt: arr(S("small"), S("large")) }));
  radio.put("Kids", arr(widget({ Parent: radio, AS: N("Off"), AP: states("0") }), widget({ Parent: radio, AS: N("Off"), AP: states("1") })));
  fields.push(radio);
  fields.push(widget({ FT: N("Ch"), T: S("colour"), Ff: 1 << 17, Opt: arr(S("red"), S("green")) }));
  fields.push(widget({ FT: N("Ch"), T: S("days"), Ff: 1 << 21, Opt: arr(arr(S("m"), S("Monday")), arr(S("t"), S("Tuesday"))) }));
  d.getTrailer().get("Root").put("AcroForm", d.addObject(dict({ Fields: fields, DR: dict({ Font: dict({ Helv: d.addSimpleFont(new mupdf.Font("Helvetica")) }) }) })));
  return save(d);
}

const FILLED =
  '<xfdf><fields><field name="name"><value>Zoë (A&amp;B)</value></field><field name="address"><field name="city"><value>Oslo</value></field></field>' +
  '<field name="agree"><value>Yes</value></field><field name="size"><value>large</value></field><field name="colour"><value>green</value></field>' +
  '<field name="days"><value>m</value><value>t</value></field></fields></xfdf>';

/** The values as exported, so two documents can be compared. */
const fieldsOf = (doc: Doc) => /<fields>[\s\S]*<\/fields>/.exec(exportXfdf(doc))![0];

describe("form data", () => {
  const filled = () => {
    const d = open(formPdf());
    const out = importXfdf(d, FILLED);
    expect(out).toEqual({ added: 0, fieldsSet: 6, skipped: [] });
    return open(save(d));
  };

  it("fills in every kind of field", () => {
    const d = filled();
    const page = d.loadPage(0);
    const widgets = page.getWidgets();
    expect(widgets.map((w) => w.getValue()).slice(0, 2)).toEqual(["Zoë (A&B)", "Oslo"]);
    expect(widgets.slice(2, 5).map((w) => w.getObject().get("AS").asName())).toEqual(["Yes", "Off", "1"]);
    expect(widgets[5].getValue()).toBe("green");
    const xml = fieldsOf(d);
    expect(xml).toContain('<field name="address"><field name="city"><value>Oslo</value></field></field>');
    expect(xml).toContain('<field name="size"><value>large</value></field>');
    expect(xml).toContain('<field name="days"><value>m</value><value>t</value></field>');
    // The text is drawn, not only stored.
    expect(pagePixels(d, 0)).not.toEqual(pagePixels(open(formPdf()), 0));
  });

  it.each(["XFDF", "FDF"])("round trips through %s", (format) => {
    const source = filled();
    const target = open(formPdf());
    const out = format === "XFDF" ? importXfdf(target, exportXfdf(source)) : importFdf(target, exportFdf(source));
    expect(out).toEqual({ added: 0, fieldsSet: 6, skipped: [] });
    expect(fieldsOf(open(save(target)))).toBe(fieldsOf(source));
    expect(pagePixels(open(save(target)), 0)).toEqual(pagePixels(source, 0));
  });

  it("reports fields and choices that are not there", () => {
    const d = open(formPdf());
    const out = importXfdf(d, '<xfdf><fields><field name="gone"><value>x</value></field><field name="size"><value>huge</value></field><field name="colour"><value>mauve</value></field></fields></xfdf>');
    expect(out.fieldsSet).toBe(0);
    expect(out.skipped).toHaveLength(3);
  });

  const corpus = path.join(__dirname, "..", "bench", "corpus", "form-200.pdf");
  it.skipIf(!fs.existsSync(corpus))("round trips the large benchmark form", () => {
    const bytes = new Uint8Array(fs.readFileSync(corpus));
    const source = open(bytes);
    const xml = exportXfdf(source);
    const count = (xml.match(/<value>/g) ?? []).length;
    expect(count).toBeGreaterThan(0);
    const target = open(bytes);
    const out = importXfdf(target, xml);
    expect(out.skipped).toEqual([]);
    expect(fieldsOf(target)).toBe(fieldsOf(source));
  });
});
