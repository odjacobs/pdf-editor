/// Writes public/dev/flat-form.pdf: a printed form with nothing to fill in
/// yet (lines, boxes, tick boxes and circles drawn on the page), for trying
/// out the finding and making of form fields.
/// Run: node scripts/make-form-fixture.mjs
import fs from "node:fs";
import path from "node:path";
import * as mupdf from "mupdf";

const H = 792;
const n = (v) => String(Math.round(v * 100) / 100);
const text = (x, y, words, size = 10, font = "F1") => `BT /${font} ${size} Tf ${n(x)} ${n(H - y)} Td (${words.replace(/[()\\]/g, "\\$&")}) Tj ET`;
const rule = (x0, y, x1, w = 0.5) => `${n(w)} w ${n(x0)} ${n(H - y)} m ${n(x1)} ${n(H - y)} l S`;
const box = (x, y, w, h, lw = 0.5) => `${n(lw)} w ${n(x)} ${n(H - y - h)} ${n(w)} ${n(h)} re S`;
function circle(cx, cy, r) {
  const k = 0.5523 * r;
  const y = H - cy;
  const p = (...v) => v.map(n).join(" ");
  return [`0.5 w ${p(cx - r, y)} m`, `${p(cx - r, y + k, cx - k, y + r, cx, y + r)} c`, `${p(cx + k, y + r, cx + r, y + k, cx + r, y)} c`, `${p(cx + r, y - k, cx + k, y - r, cx, y - r)} c`, `${p(cx - k, y - r, cx - r, y - k, cx - r, y)} c h S`].join(" ");
}

const content = [
  text(72, 80, "Library membership", 20, "F2"),
  text(72, 100, "Please fill in every part and hand the form to the desk."),
  text(72, 150, "Full name:"), rule(150, 152, 420),
  text(72, 180, "Address:"), rule(150, 182, 420), rule(150, 206, 420),
  text(72, 240, "Date of birth:"), rule(150, 242, 300),
  text(72, 280, "Postcode:"),
  ...[0, 1, 2, 3, 4, 5].map((i) => box(150 + i * 18, 266, 18, 20)),
  box(72, 320, 10, 10), text(88, 329, "Send me the newsletter"),
  box(72, 344, 10, 10), text(88, 353, "I am under 18"),
  text(72, 390, "Card type:"), circle(155, 386, 5), text(165, 390, "Adult"), circle(225, 386, 5), text(235, 390, "Child"),
  text(72, 430, "Anything we should know:"), box(72, 440, 348, 70),
  text(72, 560, "Signature:"), rule(150, 562, 330), text(350, 560, "Date:"), rule(385, 562, 480),
];

const doc = new mupdf.PDFDocument();
const font = (name) => doc.addObject({ Type: doc.newName("Font"), Subtype: doc.newName("Type1"), BaseFont: doc.newName(name), Encoding: doc.newName("WinAnsiEncoding") });
const resources = doc.addObject({ Font: { F1: font("Helvetica"), F2: font("Helvetica-Bold") } });
doc.insertPage(-1, doc.addPage([0, 0, 612, H], 0, resources, content.join("\n")));
const out = path.join(import.meta.dirname, "..", "public", "dev", "flat-form.pdf");
fs.writeFileSync(out, doc.saveToBuffer("compress").asUint8Array());
console.log("wrote", out);
