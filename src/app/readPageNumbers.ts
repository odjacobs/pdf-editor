/// Reading the page number in one area of each page: from the page's own text,
/// or, where the area has none, from an image of the area only. The document
/// does not change.
import { areaAt, pageNumberIn, type PageArea, type PageNumber } from "../engine/collate";
import type { EngineClient } from "../engine/client";
import { openReader, type Reader } from "../ocr/reader";

/** The resolution areas are drawn at for character recognition. */
const DPI = 300;
/** No pixel darker than this: there is nothing to read. */
const BLANK = 200;

/** The number on each of these pages, or null for one that has none. Stops with an AbortError when `signal` aborts. */
export async function readPageNumbers(
  engine: EngineClient,
  pages: number[],
  area: PageArea,
  mirror: boolean,
  progress: (done: number) => void,
  signal: AbortSignal,
): Promise<(PageNumber | null)[]> {
  const numbers: (PageNumber | null)[] = [];
  let reader: Reader | undefined;
  try {
    for (const page of pages) {
      signal.throwIfAborted();
      const here = areaAt(area, page, mirror);
      let text = await engine.call("pageAreaText", page, here);
      if (!text) {
        const image = await engine.call("areaImage", page, here, DPI);
        if (image.pixels.some((gray) => gray < BLANK)) {
          reader ??= await openReader(["eng"]);
          signal.throwIfAborted();
          const read = await reader.read(image);
          text = read.lines.flatMap((line) => line.words.map((word) => word.text)).join(" ");
        }
      }
      numbers.push(pageNumberIn(text));
      progress(numbers.length);
    }
    signal.throwIfAborted();
    return numbers;
  } finally {
    await reader?.close();
  }
}
