/// Making pictures and plain text from a document's pages, and a document
/// from pictures.
import type * as MuPDF from "mupdf";
import type { FromImages, ImageExport, Picture, SourceImage, TextExport } from "./convert-types";

let mupdf: typeof MuPDF;
export function useMupdf(module: typeof MuPDF): void {
  mupdf = module;
}

type Doc = MuPDF.PDFDocument;

/** The most pixels a picture of a page may have: beyond this the memory to draw it is not there. */
const MOST_PIXELS = 400e6;

const copy = (bytes: Uint8Array) => bytes.slice();

/** A picture of a page, as a PNG or JPEG file. */
export function exportImage(doc: Doc, index: number, options: ImageExport): Uint8Array {
  if (!(options.dpi >= 1 && options.dpi <= 2400)) throw new Error("The resolution must be between 1 and 2400 pixels per inch");
  const page = doc.loadPage(index);
  try {
    const [x0, y0, x1, y1] = page.getBounds();
    const scale = options.dpi / 72;
    if ((x1 - x0) * scale * (y1 - y0) * scale > MOST_PIXELS) throw new Error("The page is too large to draw at this resolution");
    const jpeg = options.format === "jpeg";
    const space = options.gray ? mupdf.ColorSpace.DeviceGray : mupdf.ColorSpace.DeviceRGB;
    // JPEG has no way to leave the paper out.
    const pixmap = page.toPixmap([scale, 0, 0, scale, 0, 0], space, !jpeg && !!options.transparent, !options.contentOnly);
    try {
      pixmap.setResolution(options.dpi, options.dpi);
      const quality = Math.min(100, Math.max(1, Math.round(options.quality ?? 90)));
      return copy(jpeg ? pixmap.asJPEG(quality, false) : pixmap.asPNG());
    } finally {
      pixmap.destroy();
    }
  } finally {
    page.destroy();
  }
}

/** A stored picture as a file: JPEG when it has no transparency and that is much the smaller, as it is for photographs. */
function pictureFile(image: MuPDF.Image): { format: "png" | "jpeg"; bytes: Uint8Array } {
  let pixmap = image.toPixmap();
  try {
    const space = pixmap.getColorSpace();
    // PNG and the programs that read these pictures know gray and RGB only.
    if (!space || !(space.isGray() || space.isRGB())) {
      const rgb = pixmap.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, !!pixmap.getAlpha());
      pixmap.destroy();
      pixmap = rgb;
    }
    const png = copy(pixmap.asPNG());
    const photo = !pixmap.getAlpha() && !image.getMask() && !image.getImageMask() && pixmap.getWidth() * pixmap.getHeight() >= 64 * 64;
    if (photo) {
      const jpeg = copy(pixmap.asJPEG(90, false));
      if (jpeg.length < png.length / 2) return { format: "jpeg", bytes: jpeg };
    }
    return { format: "png", bytes: png };
  } finally {
    pixmap.destroy();
  }
}

/** The pictures placed on a page, top to bottom as they were drawn. */
export function pagePictures(doc: Doc, index: number): Picture[] {
  const page = doc.loadPage(index);
  const found: Picture[] = [];
  try {
    const text = page.toStructuredText("preserve-images");
    try {
      text.walk({
        onImageBlock(bbox, _transform, image) {
          const [x0, y0, x1, y1] = bbox;
          if (x1 - x0 < 1 || y1 - y0 < 1) return;
          try {
            found.push({ kind: "picture", box: [x0, y0, x1, y1], ...pictureFile(image) });
          } catch {
            // A picture that cannot be read is left out; the rest are still wanted.
          }
        },
      });
    } finally {
      text.destroy();
    }
  } finally {
    page.destroy();
  }
  return found;
}

/** The text of pages as their lines stand, each page's blocks in reading order. */
export function exportText(doc: Doc, pages: number[], options: TextExport): string {
  const newline = options.newline ?? "\n";
  const parts: string[] = [];
  pages.forEach((index, n) => {
    const page = doc.loadPage(index);
    let lines: string;
    try {
      const text = page.toStructuredText("preserve-whitespace,dehyphenate");
      try {
        lines = text.asText();
      } finally {
        text.destroy();
      }
    } finally {
      page.destroy();
    }
    // Lines keep what is on them; the blank lines MuPDF ends a page with go.
    const body = lines.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").replace(/^\n+|\n+$/g, "");
    if (options.between === "heading") parts.push(`${n ? "\n" : ""}--- Page ${index + 1} ---\n`);
    else if (n) parts.push(options.between === "formFeed" ? "\f" : "\n");
    parts.push(body + "\n");
  });
  const all = parts.join("");
  return newline === "\n" ? all : all.replace(/\n/g, newline);
}

/** The pictures in a file: one, but for a TIFF, which can hold many. */
/** A picture as its file holds it, and how the file says it is to be turned to be seen upright (EXIF's orientation, 1 to 8). */
interface Read {
  image: MuPDF.Image;
  orientation: number;
}

/**
 * The orientation stated in each directory of a TIFF structure that starts
 * at `start`: a TIFF file has one for each picture, and the EXIF block of a
 * JPEG or PNG is a TIFF structure with one. 1 (upright) where none is stated.
 */
function tiffOrientations(bytes: Uint8Array, start: number): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const found: number[] = [];
  try {
    const little = bytes[start] === 0x49;
    if (bytes[start] !== bytes[start + 1] || (!little && bytes[start] !== 0x4d) || view.getUint16(start + 2, little) !== 42) return found;
    const seen = new Set<number>();
    for (let at = view.getUint32(start + 4, little); at && !seen.has(at) && found.length < 10_000; ) {
      seen.add(at);
      const dir = start + at;
      const entries = view.getUint16(dir, little);
      let orientation = 1;
      for (let i = 0; i < entries; i++) {
        const entry = dir + 2 + i * 12;
        if (view.getUint16(entry, little) !== 0x0112) continue;
        const value = view.getUint16(entry + 2, little) === 3 ? view.getUint16(entry + 8, little) : view.getUint32(entry + 8, little);
        if (value >= 1 && value <= 8) orientation = value;
      }
      found.push(orientation);
      at = view.getUint32(dir + 2 + entries * 12, little);
    }
  } catch {
    // A structure that runs off the end of the file: what was read so far stands.
  }
  return found;
}

/** How a picture file says its picture is to be turned: from a JPEG's or PNG's EXIF block. 1 when it says nothing. */
function exifOrientation(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    if (bytes[0] === 0xff && bytes[1] === 0xd8) {
      // JPEG: the segments before the picture's own data.
      for (let at = 2; at + 4 <= bytes.length && bytes[at] === 0xff; ) {
        const marker = bytes[at + 1];
        if (marker === 0xda || marker === 0xd9) break;
        const length = view.getUint16(at + 2);
        // "Exif", two zero bytes, then the TIFF structure.
        if (marker === 0xe1 && view.getUint32(at + 4) === 0x45786966 && view.getUint16(at + 8) === 0) return tiffOrientations(bytes, at + 10)[0] ?? 1;
        at += 2 + length;
      }
    } else if (view.getUint32(0) === 0x89504e47) {
      // PNG: the chunks before the picture's own data.
      for (let at = 8; at + 12 <= bytes.length; ) {
        const [length, type] = [view.getUint32(at), view.getUint32(at + 4)];
        if (type === 0x65584966) return tiffOrientations(bytes, at + 8)[0] ?? 1; // eXIf
        if (type === 0x49444154) break; // IDAT
        at += 12 + length;
      }
    }
  } catch {
    // Cut short: it says nothing we can read.
  }
  return 1;
}

/**
 * What draws a picture upright, for each orientation a file can state: a
 * matrix from the square the picture is drawn in to the same square, turned
 * or mirrored. From 5 on the picture lies on its side, and is as wide as it is stored tall.
 */
const UPRIGHT: Record<number, string> = {
  2: "-1 0 0 1 1 0",
  3: "-1 0 0 -1 1 1",
  4: "1 0 0 -1 0 1",
  5: "0 -1 -1 0 1 1",
  6: "0 -1 1 0 0 1",
  7: "0 1 1 0 0 0",
  8: "0 1 -1 0 1 0",
};

function readImages(bytes: Uint8Array): Read[] {
  const tiff = bytes.length > 4 && ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 42) || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[3] === 42));
  if (tiff) {
    const orientations = tiffOrientations(bytes, 0);
    const file = mupdf.Document.openDocument(bytes, "image/tiff");
    try {
      const count = file.countPages();
      if (count > 1) {
        const images: MuPDF.Image[] = [];
        for (let i = 0; i < count; i++) {
          const page = file.loadPage(i);
          // The picture alone, without the page MuPDF wraps it in.
          const text = page.toStructuredText("preserve-images");
          try {
            text.walk({
              onImageBlock(_bbox, _transform, image) {
                images.push(image);
              },
            });
          } finally {
            text.destroy();
            page.destroy();
          }
        }
        // The directories are trusted to be the pictures, in order, only when there is one for each.
        if (images.length === count) return images.map((image, i) => ({ image, orientation: orientations.length === count ? orientations[i] : 1 }));
      }
    } finally {
      file.destroy();
    }
    return [{ image: new mupdf.Image(bytes), orientation: orientations[0] ?? 1 }];
  }
  return [{ image: new mupdf.Image(bytes), orientation: exifOrientation(bytes) }];
}

const number = (n: number) => String(Math.round(n * 1000) / 1000);

/** A new PDF with a page for each picture. */
export function pdfFromImages(sources: SourceImage[], options: FromImages): Uint8Array {
  if (!sources.length) throw new Error("There are no pictures to make pages of");
  const margin = Math.max(0, options.margin ?? 0);
  const out = new mupdf.PDFDocument();
  try {
    sources.forEach((source, n) => {
      let images: Read[];
      try {
        images = readImages(source.bytes);
      } catch {
        throw new Error(`Picture ${n + 1} is not a picture this app can read`);
      }
      for (const { image, orientation } of images) {
        const [pw, ph] = [image.getWidth(), image.getHeight()];
        const stated = (res: number) => (res > 0 ? res : (options.dpi ?? 96));
        // Its size in points at its own resolution, as it is seen once turned the way its file says.
        const stored = [(pw * 72) / stated(image.getXResolution()), (ph * 72) / stated(image.getYResolution())];
        const [iw, ih] = orientation >= 5 ? [stored[1], stored[0]] : stored;
        let [width, height, x, y, w, h] = [iw, ih, 0, 0, iw, ih];
        if (options.page !== "image") {
          ({ width, height } = options.page);
          if (options.turn && iw > ih !== width > height) [width, height] = [height, width];
          const room = [Math.max(1, width - margin * 2), Math.max(1, height - margin * 2)];
          const fit = Math.min(room[0] / iw, room[1] / ih);
          [w, h] = [iw * fit, ih * fit];
          [x, y] = [(width - w) / 2, (height - h) / 2];
        }
        const resources = out.newDictionary();
        const pictures = out.newDictionary();
        pictures.put("Im0", out.addImage(image));
        resources.put("XObject", pictures);
        const upright = UPRIGHT[orientation] ? `${UPRIGHT[orientation]} cm ` : "";
        const content = `q ${number(w)} 0 0 ${number(h)} ${number(x)} ${number(y)} cm ${upright}/Im0 Do Q\n`;
        out.insertPage(-1, out.addPage([0, 0, width, height], 0, resources, content));
      }
    });
    const buffer = out.saveToBuffer("garbage=3,compress=yes,objstms=yes");
    const bytes = copy(buffer.asUint8Array());
    buffer.destroy();
    return bytes;
  } finally {
    out.destroy();
  }
}
