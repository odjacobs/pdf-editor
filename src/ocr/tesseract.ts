/// Between the engine and Tesseract: a page's picture in a form Tesseract
/// reads, and what Tesseract read in the form the engine takes. No part of
/// this runs Tesseract; see reader.ts for that.
import type { OcrInput, OcrLine, OcrPage } from "../engine/types";

/** The picture as a PGM file: a line of text saying its size, then the gray pixels as they are. */
export function pgm(input: OcrInput): Uint8Array {
  const head = new TextEncoder().encode(`P5\n${input.width} ${input.height}\n255\n`);
  const file = new Uint8Array(head.length + input.pixels.length);
  file.set(head);
  file.set(input.pixels, head.length);
  return file;
}

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
/** As much of what Tesseract gives back (its `blocks` output) as is used. */
export interface TesseractBlocks {
  blocks:
    | {
        paragraphs: {
          lines: {
            words: { text: string; confidence: number; bbox: Box }[];
            baseline: Box;
            rowAttributes?: { ascenders: number; descenders: number; rowHeight: number };
            bbox: Box;
          }[];
        }[];
      }[]
    | null;
}

/** What was read, in the page's points. Words read with less confidence than `least` (0 to 100) are left out: they are more often specks than words. */
export function pageOf(data: TesseractBlocks, input: OcrInput, least = 20): OcrPage {
  const k = 72 / input.dpi;
  const lines: OcrLine[] = [];
  for (const block of data.blocks ?? []) {
    for (const paragraph of block.paragraphs) {
      for (const line of paragraph.lines) {
        const base = line.baseline;
        const run = base.x1 - base.x0;
        // Where the line's baseline is at some distance across the picture.
        const baseAt = (x: number) => (Math.abs(run) < 1 ? line.bbox.y1 : base.y0 + ((x - base.x0) / run) * (base.y1 - base.y0));
        const words = line.words
          .filter((word) => word.text.trim() && word.confidence >= least && word.bbox.x1 > word.bbox.x0)
          .map((word) => ({
            text: word.text,
            box: [word.bbox.x0 * k, word.bbox.y0 * k, word.bbox.x1 * k, word.bbox.y1 * k] as [number, number, number, number],
            baseline: [word.bbox.x0 * k, baseAt(word.bbox.x0) * k, word.bbox.x1 * k, baseAt(word.bbox.x1) * k] as [number, number, number, number],
            confidence: word.confidence,
          }));
        if (!words.length) continue;
        // The height of the row of letters, from the top of the tall ones to the bottom of those that hang down: about the size of the type.
        const row = line.rowAttributes;
        const tall = row && row.rowHeight > 0 ? row.rowHeight : line.bbox.y1 - line.bbox.y0;
        lines.push({ words, size: Math.max(4, Math.min(400, tall * k)) });
      }
    }
  }
  return { page: input.page, lines };
}
