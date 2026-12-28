/// The cover page of a portfolio: the page a reader that knows nothing of
/// portfolios shows, saying what the file is and listing what it holds. It is
/// laid out by MuPDF from a little HTML, which takes names in any script.
import type * as MuPDF from "mupdf";

/** Marks the content of a cover made here, with its title, so that it can be drawn again when the files change. */
export const COVER = "PdfEditorCover";

/** As many names as fit on the one page. */
const LISTED = 24;
const LONGEST = 60;

const escape = (text: string) => text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const shorten = (text: string) => (text.length > LONGEST ? `${text.slice(0, LONGEST - 1)}…` : text);

/** A one-page PDF for `title` listing `names`, as bytes. */
export function coverPdf(mupdf: typeof MuPDF, title: string, names: string[]): Uint8Array {
  const more = names.length - LISTED;
  const count = names.length === 1 ? "It contains 1 file:" : names.length ? `It contains ${names.length} files:` : "It contains no files.";
  const html = `<html><head><style>
      body { font-family: sans-serif; margin: 54pt; }
      h1 { font-size: 20pt; } p { font-size: 11pt; } li { font-size: 10pt; }
    </style></head><body>
    <h1>${escape(shorten(title))}</h1>
    <p>This is a PDF portfolio. It keeps a set of files in one PDF. A program that can show portfolios lists the files. In other programs, find the files in the attachments.</p>
    <p>${count}</p>
    <ul>${names.slice(0, LISTED).map((name) => `<li>${escape(shorten(name))}</li>`).join("")}</ul>
    ${more > 0 ? `<p>and ${more} more</p>` : ""}
    </body></html>`;
  const laid = mupdf.Document.openDocument(new TextEncoder().encode(html), "text/html");
  const written = new mupdf.Buffer();
  try {
    laid.layout(612, 792, 11);
    const writer = new mupdf.DocumentWriter(written, "pdf", "");
    const page = laid.loadPage(0);
    page.run(writer.beginPage([0, 0, 612, 792]), mupdf.Matrix.identity);
    writer.endPage();
    writer.close();
    page.destroy();
    const pdf = mupdf.Document.openDocument(written.asUint8Array().slice(), "application/pdf").asPDF()!;
    try {
      // The fonts that reach other scripts are large until cut down to what is used.
      pdf.subsetFonts();
      const contents = pdf.findPage(0).get("Contents");
      (contents.isArray() ? contents.get(0) : contents).put(COVER, pdf.newString(title));
      return pdf.saveToBuffer("garbage=4,compress=yes").asUint8Array().slice();
    } finally {
      pdf.destroy();
    }
  } finally {
    written.destroy();
    laid.destroy();
  }
}

/**
 * Draw the cover again with the files as they now are, when the first page is
 * still a cover made here. One whose content has since been edited has lost
 * the mark, and is left as the user made it.
 */
export function refreshCover(mupdf: typeof MuPDF, doc: MuPDF.PDFDocument, names: string[]): void {
  const page = doc.findPage(0);
  const contents = page.get("Contents");
  if (!contents.isStream()) return;
  const title = contents.get(COVER);
  if (!title.isString()) return;
  const made = mupdf.Document.openDocument(coverPdf(mupdf, title.asString(), names), "application/pdf").asPDF()!;
  try {
    const map = doc.newGraftMap();
    const from = made.findPage(0);
    page.put("Contents", map.graftObject(from.get("Contents")));
    page.put("Resources", map.graftObject(from.get("Resources")));
    map.destroy();
  } finally {
    made.destroy();
  }
}
