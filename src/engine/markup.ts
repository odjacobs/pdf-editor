/// Making and redrawing the comment and review annotations. MuPDF draws every
/// kind of them itself. What is here sets them up, and puts right the places
/// where MuPDF's drawing falls short (see redraw).
import type * as MuPDF from "mupdf";
import { decimalPlaces, measure } from "./measure";
import type { AnnotSpec, MeasureKind, MeasureScale, Point, Rect, Rgb } from "./types";

type Mupdf = typeof MuPDF;
type Spec<T extends AnnotSpec["type"]> = Extract<AnnotSpec, { type: T }>;

/** The size MuPDF draws a caret, whatever its rectangle. */
const CARET: Point = [20, 14];
/** The size MuPDF draws the picture for a named stamp, before fitting it to the rectangle. */
const STAMP: Point = [190, 50];
/** The size MuPDF draws the icon of an attached file. */
const FILE_ICON = 16;
/** The size of the text MuPDF writes on a measured line. */
const CAPTION_SIZE = 12;

const apply = (m: MuPDF.Matrix, [x, y]: Point): Point => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

/** The smallest rectangle around some points. */
function around(points: Point[]): Rect {
  const [xs, ys] = [points.map((p) => p[0]), points.map((p) => p[1])];
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

const readRect = (object: MuPDF.PDFObject): Rect => {
  const n = [0, 1, 2, 3].map((k) => object.get(k).asNumber());
  return around([[n[0], n[1]], [n[2], n[3]]]);
};

/** Quarter turns clockwise at which the page is shown. */
function pageTurn(page: MuPDF.PDFPage): number {
  const turn = page.getObject().getInheritable("Rotate");
  return turn.isNumber() ? ((Math.round(turn.asNumber() / 90) % 4) + 4) % 4 : 0;
}

/** Quarter turns that an annotation's picture is turned by, to be upright on a page shown turned. */
function pictureTurn(picture: MuPDF.PDFObject): number {
  const matrix = picture.isStream() ? picture.get("Matrix") : null;
  if (!matrix?.isArray()) return 0;
  const [a, b] = [matrix.get(0).asNumber(), matrix.get(1).asNumber()];
  return ((Math.round((Math.atan2(b, a) * 2) / Math.PI) % 4) + 4) % 4;
}

const pictureOf = (annot: MuPDF.PDFAnnotation) => annot.getObject().get("AP", "N");

/** The points of a callout's line as the page shows them, from its tip; null when it has none. (MuPDF's own getCalloutLine reads them wrongly.) */
function calloutLine(page: MuPDF.PDFPage, annot: MuPDF.PDFAnnotation): Point[] | null {
  const object = annot.getObject();
  const line = object.get("CL");
  if (object.get("IT").asName() !== "FreeTextCallout" || !line.isArray() || line.length < 4) return null;
  const toPage = page.getTransform();
  const points: Point[] = [];
  for (let i = 0; i + 1 < line.length && i < 6; i += 2) points.push(apply(toPage, [line.get(i).asNumber(), line.get(i + 1).asNumber()]));
  return points;
}

/** Carry the box and the line of a callout to new places together. False when the annotation is not a callout. */
export function changeCallout(page: MuPDF.PDFPage, annot: MuPDF.PDFAnnotation, change: (points: Point[]) => Point[]): boolean {
  const line = calloutLine(page, annot);
  if (!line) return false;
  const [x0, y0, x1, y1] = annot.getRect();
  // MuPDF's box takes in the outer half of the border; the line meets the border's middle.
  const half = annot.getBorderWidth() / 2;
  const [a, b, ...moved] = change([[x0 + half, y0 + half], [x1 - half, y1 - half], ...line]);
  // The line goes second: setting the box makes MuPDF draw a line of its own choosing.
  annot.setRect([a[0] - half, a[1] - half, b[0] + half, b[1] + half]);
  annot.setCalloutLine(moved);
  return true;
}

/** Fill in a text box with a line ending in an arrow at what it is about. */
export function makeCallout(annot: MuPDF.PDFAnnotation, spec: Spec<"Callout">) {
  const [x0, y0, x1, y1] = spec.rect;
  const [middleX, middleY] = [(x0 + x1) / 2, (y0 + y1) / 2];
  const toward = spec.knee ?? spec.tip;
  // The line leaves the box from the middle of the side that faces where it goes.
  const sides: [distance: number, at: Point][] = [
    [x0 - toward[0], [x0, middleY]],
    [toward[0] - x1, [x1, middleY]],
    [y0 - toward[1], [middleX, y0]],
    [toward[1] - y1, [middleX, y1]],
  ];
  const start = sides.reduce((best, side) => (side[0] > best[0] ? side : best))[1];
  annot.setIntent("FreeTextCallout");
  annot.setRect(spec.rect);
  annot.setContents(spec.text);
  annot.setDefaultAppearance("Helv", spec.fontSize, spec.color);
  annot.setBorderWidth(1);
  annot.setCalloutStyle("OpenArrow");
  annot.setCalloutLine(spec.knee ? [spec.tip, spec.knee, start] : [spec.tip, start]);
}

export function makePolygon(annot: MuPDF.PDFAnnotation, spec: Spec<"Polygon" | "PolyLine">) {
  if (spec.points.length < (spec.type === "Polygon" ? 3 : 2)) throw new Error("There are not sufficient points");
  annot.setVertices(spec.points);
  annot.setColor(spec.color);
  annot.setBorderWidth(spec.width);
  if (spec.fill) annot.setInteriorColor(spec.fill);
  if (spec.cloudy && spec.type === "Polygon") {
    annot.setIntent("PolygonCloud");
    annot.setBorderEffect("Cloudy");
    annot.setBorderEffectIntensity(2);
  }
}

/** Fill in a mark whose tip points at `at`, where text is to go in. */
export function makeCaret(annot: MuPDF.PDFAnnotation, at: Point, text: string, color: Rgb) {
  annot.setRect([at[0] - CARET[0] / 2, at[1], at[0] + CARET[0] / 2, at[1] + CARET[1]]);
  annot.setContents(text);
  annot.setColor(color);
}

/**
 * Fill in the two marks that stand for replacing text, as Acrobat writes
 * them: the caret holds the new text and is the comment; the strike-out is
 * grouped with it. (The other way about, Acrobat lists the strike-out, which has no text.)
 */
export function makeReplace(doc: MuPDF.PDFDocument, strike: MuPDF.PDFAnnotation, caret: MuPDF.PDFAnnotation, spec: Spec<"Replace">) {
  const last = spec.quads.at(-1);
  if (!last) throw new Error("There is no text to replace");
  strike.setQuadPoints(spec.quads);
  strike.setColor(spec.color);
  strike.getObject().put("IT", "StrikeOutTextEdit");
  // The tip goes a little above the text's bottom right corner, which is about where the letters stand.
  const [topX, topY, bottomX, bottomY] = [last[2], last[3], last[6], last[7]];
  makeCaret(caret, [bottomX + (topX - bottomX) * 0.2, bottomY + (topY - bottomY) * 0.2], spec.text, spec.color);
  const object = caret.getObject();
  object.put("IT", "Replace");
  strike.getObject().put("IRT", doc.newIndirect(object.asIndirect()));
  strike.getObject().put("RT", "Group");
}

export function makeFileAttachment(
  mupdf: Mupdf,
  doc: MuPDF.PDFDocument,
  page: MuPDF.PDFPage,
  annot: MuPDF.PDFAnnotation,
  spec: Spec<"FileAttachment">,
) {
  // The icon stays upright however the page is turned, held by the corner of
  // its rectangle that is the top left on an unturned page. That corner is `at`.
  const toPage = page.getTransform();
  const [x, y] = apply(mupdf.Matrix.invert(toPage), spec.at);
  annot.setRect(around([apply(toPage, [x, y - FILE_ICON]), apply(toPage, [x + FILE_ICON, y])]));
  const now = new Date();
  const file = doc.addEmbeddedFile(spec.name, "application/octet-stream", spec.bytes, now, now, true);
  if (spec.description) {
    putString(doc, file, "Desc", spec.description);
    annot.setContents(spec.description);
  }
  annot.setFileSpec(file);
}

// Through newString: given bare to MuPDF, a string becomes a PDF name.
const putString = (doc: MuPDF.PDFDocument, object: MuPDF.PDFObject, key: string, text: string) => object.put(key, doc.newString(text));

const MEASURE_INTENTS: Record<MeasureKind, string> = {
  distance: "LineDimension",
  perimeter: "PolyLineDimension",
  area: "PolygonDimension",
};

/** Points of page space to one unit of the PDF's own coordinates: 1, except on pages measured in larger units. */
function userUnit(page: MuPDF.PDFPage): number {
  const unit = page.getObject().get("UserUnit");
  return unit.isNumber() && unit.asNumber() > 0 ? unit.asNumber() : 1;
}

/** The scale of a measurement in the PDF's own terms, so that other programs can go on measuring with it. */
function putScale(doc: MuPDF.PDFDocument, page: MuPDF.PDFPage, annot: MuPDF.PDFAnnotation, value: number, scale: MeasureScale) {
  const format = (unit: string, factor: number) => {
    const entry = doc.newDictionary();
    entry.put("Type", "NumberFormat");
    putString(doc, entry, "U", unit);
    entry.put("C", factor);
    entry.put("D", 10 ** decimalPlaces(value));
    return [entry];
  };
  const dictionary = doc.newDictionary();
  dictionary.put("Type", "Measure");
  dictionary.put("Subtype", "RL");
  putString(doc, dictionary, "R", `1 ${scale.unit} = ${Number(scale.pointsPerUnit.toFixed(4))} pt`);
  dictionary.put("X", format(scale.unit, userUnit(page) / scale.pointsPerUnit));
  dictionary.put("D", format(scale.unit, 1));
  dictionary.put("A", format(`${scale.unit}²`, 1));
  annot.getObject().put("Measure", dictionary);
}

export function makeMeasure(doc: MuPDF.PDFDocument, page: MuPDF.PDFPage, annot: MuPDF.PDFAnnotation, spec: Spec<"Measure">) {
  const { kind, points, scale } = spec;
  if (kind === "distance" ? points.length !== 2 : points.length < (kind === "area" ? 3 : 2)) {
    throw new Error("The number of points for this measurement is incorrect");
  }
  const { value, label } = measure(kind, points, scale);
  if (kind === "distance") {
    // The value is written along the line, so the line runs the way that text reads.
    const [a, b] = points;
    const forwards = a[0] < b[0] || (a[0] === b[0] && a[1] >= b[1]);
    annot.setLine(forwards ? a : b, forwards ? b : a);
    annot.setLineEndingStyles("OpenArrow", "OpenArrow");
    annot.setLineCaption(true);
  } else annot.setVertices(points);
  annot.setColor(spec.color);
  annot.setBorderWidth(spec.width);
  annot.setContents(label);
  annot.getObject().put("IT", MEASURE_INTENTS[kind]);
  putScale(doc, page, annot, value, scale);
}

/** Work out a measurement again after a change of shape. Nothing happens to other annotations, or where the scale is of a kind not written here. */
export function remeasure(page: MuPDF.PDFPage, annot: MuPDF.PDFAnnotation) {
  const object = annot.getObject();
  const intent = object.get("IT").asName();
  const kind = (Object.keys(MEASURE_INTENTS) as MeasureKind[]).find((k) => MEASURE_INTENTS[k] === intent);
  const dictionary = object.get("Measure");
  if (!kind || !dictionary.isDictionary()) return;
  const [x, d, a] = ["X", "D", "A"].map((key) => dictionary.get(key));
  // Others may show one length in several units ("5 ft 3 in"), or scale lengths and areas further.
  if (![x, d, a].every((formats) => formats.isArray() && formats.length === 1)) return;
  const factor = x.get(0).get("C").asNumber();
  if (!(factor > 0) || d.get(0).get("C").asNumber() !== 1 || a.get(0).get("C").asNumber() !== 1) return;
  const scale = { pointsPerUnit: userUnit(page) / factor, unit: x.get(0).get("U").asString() };
  annot.setContents(measure(kind, kind === "distance" ? annot.getLine() : annot.getVertices(), scale).label);
}

/** Set the drawing of an annotation upright on a page shown turned, which MuPDF does only for text. */
function turnPicture(annot: MuPDF.PDFAnnotation, turn: number, [width, height]: Point, room: Rect) {
  const object = annot.getObject();
  const picture = pictureOf(annot);
  if (!picture.isStream()) return;
  // Something else than what MuPDF draws, such as a picture used as a stamp.
  const box = readRect(picture.get("BBox"));
  if (Math.abs(box[2] - box[0] - width) > 0.01 || Math.abs(box[3] - box[1] - height) > 0.01) return;
  picture.put("Matrix", [[1, 0, 0, 1, 0, 0], [0, 1, -1, 0, 0, 0], [-1, 0, 0, -1, 0, 0], [0, -1, 1, 0, 0, 0]][turn]);
  const [w, h] = turn % 2 ? [height, width] : [width, height];
  const scale = Math.min((room[2] - room[0]) / w, (room[3] - room[1]) / h);
  const [x, y] = [(room[0] + room[2]) / 2, (room[1] + room[3]) / 2];
  object.put("Rect", [x - (w * scale) / 2, y - (h * scale) / 2, x + (w * scale) / 2, y + (h * scale) / 2]);
}

/** MuPDF has the wording of every standard stamp but this one, which it writes small and in lower case. */
function fixVoidStamp(annot: MuPDF.PDFAnnotation) {
  const picture = pictureOf(annot);
  if (annot.getIcon() !== "Void" || !picture.isStream()) return;
  const buffer = picture.readStream();
  const drawing = buffer.asString();
  buffer.destroy();
  // As it writes "SOLD": centred, at the size it uses for short words.
  const fixed = drawing.replace(/\/Times 20 Tf\s+\S+ \S+ Td\s+\(Void\) Tj/, "/Times 30 Tf\n55.835 13 Td\n(VOID) Tj");
  if (fixed !== drawing) picture.writeStream(fixed);
}

/** Where a line is too short to hold its caption, MuPDF writes it above the line but cuts part of it off. Make the room for it. */
function fitCaption(mupdf: Mupdf, annot: MuPDF.PDFAnnotation) {
  const object = annot.getObject();
  const picture = pictureOf(annot);
  const line = object.get("L");
  if (!annot.getLineCaption() || !picture.isStream() || !line.isArray()) return;
  const [x0, y0, x1, y1] = [0, 1, 2, 3].map((k) => line.get(k).asNumber());
  const font = new mupdf.Font("Helvetica");
  let width = 0;
  for (const char of annot.getContents()) width += font.advanceGlyph(font.encodeCharacter(char.codePointAt(0)!), 0) * CAPTION_SIZE;
  font.destroy();
  const length = Math.hypot(x1 - x0, y1 - y0);
  if (length > width + 2 * CAPTION_SIZE) return;
  // Unit vectors along the line and up from it, as the text sees them.
  const along: Point = length ? [(x1 - x0) / length, (y1 - y0) / length] : [1, 0];
  const up: Point = [-along[1], along[0]];
  const corners = [-1, 1].flatMap((side) =>
    [-0.5, 1.5].map((rise): Point => [0, 1].map((k) =>
      [(x0 + x1) / 2, (y0 + y1) / 2][k] + along[k] * side * (width / 2 + 2) + up[k] * rise * CAPTION_SIZE) as Point),
  );
  for (const [holder, key] of [[object, "Rect"], [picture, "BBox"]] as const) {
    const [a, b, c, d] = readRect(holder.get(key));
    holder.put(key, around([[a, b], [c, d], ...corners]));
  }
}

/**
 * Have MuPDF draw an annotation afresh after a change, then put right what it
 * does not draw well: carets and named stamps on pages shown turned, the
 * "Void" stamp, and the captions of short measured lines. For one just made,
 * `isNew` turns it upright on its page; after that it keeps the turn it has.
 */
export function redraw(mupdf: Mupdf, page: MuPDF.PDFPage, annot: MuPDF.PDFAnnotation, isNew = false) {
  const type = annot.getType();
  if (type !== "Caret" && type !== "Stamp") {
    annot.update();
    if (type === "Line") fitCaption(mupdf, annot);
    return;
  }
  const turn = isNew ? pageTurn(page) : pictureTurn(pictureOf(annot));
  const room = readRect(annot.getObject().get("Rect"));
  annot.update();
  if (type === "Caret") {
    if (!turn) return;
    // Always drawn the same size, about the middle of the rectangle.
    const [x, y] = [(room[0] + room[2]) / 2, (room[1] + room[3]) / 2];
    const [w, h] = turn % 2 ? [CARET[1], CARET[0]] : CARET;
    turnPicture(annot, turn, CARET, [x - w / 2, y - h / 2, x + w / 2, y + h / 2]);
  } else {
    if (turn) turnPicture(annot, turn, STAMP, room);
    fixVoidStamp(annot);
  }
}
