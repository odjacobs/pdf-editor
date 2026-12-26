/// Running Tesseract in the app. Its program and language data are files of
/// the app itself (see the "ocr-files" part of vite.config.ts), so reading
/// works with no network, the same on every system.
import type { OcrInput, OcrLanguage, OcrPage } from "../engine/types";
import { pageOf, pgm, type TesseractBlocks } from "./tesseract";

/** The languages whose data comes with the app, with their names for the user. Keep in step with OCR_LANGUAGES in vite.config.ts. */
export const LANGUAGES: { code: OcrLanguage; name: string }[] = [{ code: "eng", name: "English" }];

export interface Reader {
  read(input: OcrInput): Promise<OcrPage>;
  close(): Promise<void>;
}

/** Start a reader for these languages. It holds some hundred megabytes while open: close it when the pages are read. */
export async function openReader(languages: OcrLanguage[]): Promise<Reader> {
  const { createWorker } = await import("tesseract.js");
  const folder = new URL("ocr/", document.baseURI).href;
  const worker = await createWorker(languages, 1, {
    workerPath: `${folder}worker.min.js`,
    corePath: folder.replace(/\/$/, ""),
    langPath: folder.replace(/\/$/, ""),
    // The worker's file is the app's own; no need to wrap it in another.
    workerBlobURL: false,
    // The data is at hand already: keeping a second copy in the browser's storage gains nothing.
    cacheMethod: "none",
  });
  return {
    async read(input) {
      const { data } = await worker.recognize(new Blob([pgm(input) as BlobPart]), {}, { blocks: true, text: false });
      return pageOf(data as TesseractBlocks, input);
    },
    async close() {
      await worker.terminate();
    },
  };
}
