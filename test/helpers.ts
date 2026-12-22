import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import * as mupdf from "mupdf";
import { createEngine } from "../src/engine/engine";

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
