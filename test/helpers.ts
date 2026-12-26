import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import * as mupdf from "mupdf";
import { createEngine } from "../src/engine/engine";
import { crc32 } from "../src/engine/zip";

export { mupdf };

const root = path.resolve(import.meta.dirname, "..");
const goldenDir = path.join(root, "test", "golden");

// MuPDF reports repairs and oddities on the console; tests only want failures.
mupdf.setLog({ error() {}, warning() {} } as never);

export const fixture = (name: string) => new Uint8Array(fs.readFileSync(path.join(root, "public", "dev", name)));

/** A fresh engine with the given fixture open. */
export function openFixture(name: string) {
  const engine = createEngine(mupdf);
  const info = engine.open(fixture(name));
  return { engine, info };
}

/** qpdf's program, from the PATH or where its Windows installer puts it; null when it is not installed. */
let qpdf: string | null | undefined;
function findQpdf(): string | null {
  if (qpdf !== undefined) return qpdf;
  const programs = process.env.ProgramFiles;
  const installed = programs && fs.existsSync(programs)
    ? fs.readdirSync(programs).filter((d) => /^qpdf/i.test(d)).map((d) => path.join(programs, d, "bin", "qpdf.exe"))
    : [];
  return (qpdf = ["qpdf", ...installed].find((exe) => spawnSync(exe, ["--version"]).status === 0) ?? null);
}
const hasQpdf = () => findQpdf() !== null;

/**
 * Check that a saved file is a sound PDF: it opens again from scratch, every
 * page draws, and qpdf (when installed) finds nothing wrong with its
 * structure. Returns the reopened document's page count and text.
 */
export function validatePdf(bytes: Uint8Array, password?: string): { pages: number; text: string[] } {
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  if (doc.needsPassword() && !doc.authenticatePassword(password ?? "")) throw new Error("Saved file needs a password");
  const pages = doc.countPages();
  const text: string[] = [];
  for (let i = 0; i < pages; i++) {
    const page = doc.loadPage(i);
    const pixmap = page.toPixmap([0.2, 0, 0, 0.2, 0, 0], mupdf.ColorSpace.DeviceRGB, false, true);
    pixmap.destroy();
    const stext = page.toStructuredText("");
    text.push(stext.asText());
    stext.destroy();
    page.destroy();
  }
  doc.destroy();
  if (hasQpdf()) {
    const file = path.join(fs.mkdtempSync(path.join(fs.realpathSync(process.env.TEMP ?? "/tmp"), "pdfed-")), "check.pdf");
    fs.writeFileSync(file, bytes);
    const args = password ? ["--password=" + password, "--check", file] : ["--check", file];
    const run = spawnSync(findQpdf()!, args, { encoding: "utf8" });
    fs.rmSync(path.dirname(file), { recursive: true });
    // qpdf exits 0 when clean and 3 for warnings only; 2 is an error.
    if (run.status !== 0) throw new Error("qpdf --check failed:\n" + run.stdout + run.stderr);
  }
  return { pages, text };
}

export const qpdfAvailable = hasQpdf;

/**
 * Compare rendered pixels with the picture stored in test/golden. A missing
 * picture is created; run with UPDATE_GOLDEN=1 to accept a deliberate change.
 * A few values may differ slightly, to allow for rounding.
 */
export function matchesGolden(name: string, got: { width: number; height: number; pixels?: ArrayBuffer }): string | true {
  const file = path.join(goldenDir, name + ".png");
  const rgba = new Uint8Array(got.pixels!);
  if (!fs.existsSync(file) || process.env.UPDATE_GOLDEN) {
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, got.width, got.height], true);
    pixmap.getPixels().set(rgba);
    fs.mkdirSync(goldenDir, { recursive: true });
    fs.writeFileSync(file, pixmap.asPNG());
    pixmap.destroy();
    return true;
  }
  const image = new mupdf.Image(fs.readFileSync(file));
  const pixmap = image.toPixmap();
  try {
    if (pixmap.getWidth() !== got.width || pixmap.getHeight() !== got.height) {
      return `${name}: size ${got.width}x${got.height}, golden is ${pixmap.getWidth()}x${pixmap.getHeight()}`;
    }
    const want = pixmap.getPixels();
    const n = pixmap.getNumberOfComponents();
    let off = 0;
    for (let i = 0, j = 0; i < rgba.length; i += 4, j += n) {
      for (let c = 0; c < 3; c++) if (Math.abs(rgba[i + c] - want[j + c]) > 8) off++;
    }
    const allowed = got.width * got.height * 3 * 0.001;
    return off <= allowed || `${name}: ${off} colour values differ from the golden picture (up to ${Math.floor(allowed)} allowed)`;
  } finally {
    pixmap.destroy();
    image.destroy();
  }
}

// ---- Pages made for a test ---------------------------------------------------

const FONTS = { F1: "Helvetica", F2: "Helvetica-Bold", F3: "Times-Italic", F4: "Courier" } as const;

/** Text set at a place measured from the top-left corner of a US Letter page. */
export const t = (font: keyof typeof FONTS, size: number, x: number, top: number, text: string, color = "0 g") =>
  `BT ${color} /${font} ${size} Tf ${x} ${792 - top} Td (${text.replace(/[()]/g, "\\$&")}) Tj ET 0 g\n`;
/** A line from one place to another, measured the same way. */
export const rule = (x0: number, top0: number, x1: number, top1: number) => `0.5 w ${x0} ${792 - top0} m ${x1} ${792 - top1} l S\n`;

/** A PDF with a page for each content stream given. */
export function makePdf(pages: string[], extra?: (doc: InstanceType<typeof mupdf.PDFDocument>, page: InstanceType<typeof mupdf.PDFObject>, n: number) => void): Uint8Array {
  const doc = new mupdf.PDFDocument();
  const fonts = doc.newDictionary();
  for (const [key, name] of Object.entries(FONTS)) fonts.put(key, doc.addSimpleFont(new mupdf.Font(name)));
  pages.forEach((content, n) => {
    const resources = doc.newDictionary();
    resources.put("Font", fonts);
    const page = doc.addPage([0, 0, 612, 792], 0, resources, content);
    doc.insertPage(-1, page);
    extra?.(doc, page, n);
  });
  return doc.saveToBuffer("").asUint8Array().slice();
}


// ---- Office files --------------------------------------------------------------

/** The entries of an archive, read by following its directory. */
export function unzip(bytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = bytes.length - 22;
  if (view.getUint32(end, true) !== 0x06054b50) throw new Error("Not a ZIP archive");
  const out = new Map<string, Uint8Array>();
  let at = view.getUint32(end + 16, true);
  for (let n = view.getUint16(end + 10, true); n > 0; n--) {
    if (view.getUint32(at, true) !== 0x02014b50) throw new Error("The archive's directory is broken");
    const [method, crc, packed, size, nameLength] = [view.getUint16(at + 10, true), view.getUint32(at + 16, true), view.getUint32(at + 20, true), view.getUint32(at + 24, true), view.getUint16(at + 28, true)];
    const local = view.getUint32(at + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
    const from = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const body = bytes.subarray(from, from + packed);
    const data = method === 8 ? new Uint8Array(zlib.inflateRawSync(body)) : body;
    if (data.length !== size || crc32(data) !== crc) throw new Error(`${name} does not unpack to what the archive says it holds`);
    out.set(name, data);
    at += 46 + nameLength;
  }
  return out;
}


/** The parts of an Office file as text, after checking that each XML part is well formed: every tag closed, in order. */
export function officeParts(bytes: Uint8Array): Map<string, string> {
  const parts = new Map<string, string>();
  for (const [name, data] of unzip(bytes)) {
    if (!/\.(xml|rels)$/.test(name)) continue;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    const open: string[] = [];
    for (const [, close, tag, , self] of text.replace(/^<\?xml[^>]*\?>\s*/, "").matchAll(/<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+="[^"<]*")*)\s*(\/?)>/g)) {
      if (self) continue;
      if (!close) open.push(tag);
      else if (open.pop() !== tag) throw new Error(`${name}: </${tag}> closes nothing`);
    }
    if (open.length) throw new Error(`${name}: <${open.pop()}> is never closed`);
    if (/<(?![/?A-Za-z_])|&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(text)) throw new Error(`${name}: a stray < or &`);
    parts.set(name, text);
  }
  return parts;
}
