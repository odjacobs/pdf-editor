/// The preflight report as a PDF: the words of reportLines set on A4 pages in
/// Helvetica, which is put in the file so that the report would itself pass.
import type * as MuPDF from "mupdf";
import { reportLines } from "./preflight-profiles";
import type { PreflightResult } from "./preflight-types";

const [WIDTH, HEIGHT, MARGIN] = [595, 842, 56];
const SIZES = { title: 18, heading: 13, sub: 10.5, body: 9.5 };

export function reportPdf(mupdf: typeof MuPDF, result: PreflightResult, documentName: string): Uint8Array {
  const doc = new mupdf.PDFDocument();
  const fonts = [new mupdf.Font("Helvetica"), new mupdf.Font("Helvetica-Bold")];
  try {
    const resources = doc.newDictionary();
    const list = doc.newDictionary();
    fonts.forEach((font, i) => list.put(`F${i + 1}`, doc.addFont(font)));
    resources.put("Font", list);
    const shared = doc.addObject(resources);

    let content = "";
    let y = HEIGHT - MARGIN;
    const flush = () => {
      doc.insertPage(-1, doc.addPage([0, 0, WIDTH, HEIGHT], 0, shared, content));
      content = "";
      y = HEIGHT - MARGIN;
    };
    const glyphs = (font: MuPDF.Font, text: string) =>
      [...text].map((c) => {
        const glyph = font.encodeCharacter(c.codePointAt(0)!) || font.encodeCharacter(63);
        return { char: c, hex: glyph.toString(16).padStart(4, "0"), width: font.advanceGlyph(glyph) };
      });

    for (const line of reportLines(result, documentName)) {
      const size = SIZES[line.style ?? "body"];
      const which = line.style ? 1 : 0;
      if (!line.text) {
        y -= size;
        continue;
      }
      // A heading is not left alone at the foot of a page.
      if (line.style && y < MARGIN + size * 5) flush();
      const indent = line.text.length - line.text.trimStart().length;
      const left = MARGIN + indent * size * 0.35;
      let rest = glyphs(fonts[which], line.text.trim());
      while (rest.length) {
        let used = 0;
        let cut = 0;
        while (cut < rest.length && (used += rest[cut].width * size) <= WIDTH - MARGIN - left) cut++;
        if (cut < rest.length) {
          const space = rest.slice(0, cut).map((g) => g.char).lastIndexOf(" ");
          if (space > 0) cut = space + 1;
        }
        const part = rest.slice(0, Math.max(1, cut));
        rest = rest.slice(part.length);
        if (y < MARGIN + size) flush();
        y -= size * 1.45;
        content += `BT /F${which + 1} ${size} Tf ${left.toFixed(2)} ${y.toFixed(2)} Td <${part.map((g) => g.hex).join("")}> Tj ET\n`;
      }
    }
    if (content || !doc.countPages()) flush();
    doc.setMetaData("info:Title", `Preflight report: ${documentName}`);
    doc.subsetFonts();
    const buffer = doc.saveToBuffer("garbage=1,compress=yes");
    return buffer.asUint8Array().slice();
  } finally {
    for (const font of fonts) font.destroy();
    doc.destroy();
  }
}
