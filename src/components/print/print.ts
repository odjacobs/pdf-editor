/**
 * Printing. There is no native print path: the chosen pages are drawn as
 * pictures, put in a container only the printer sees (see print.css), and
 * handed to the system print dialog with window.print(), which works both in
 * a browser and in the desktop window.
 */
import type { EngineClient, RenderedPage } from "../../engine/client";
import type { PageInfo } from "../../engine/types";
import "./print.css";

/** A page to print: its zero-based number and its size in PDF points. */
export interface PrintPage {
  index: number;
  width: number;
  height: number;
}

export interface PrintOptions {
  dpi: 150 | 300;
  /** "fit" fills the sheet keeping the page's shape; "actual" prints at true size from the top-left. */
  scale: "fit" | "actual";
}

/** Pages drawn at once, which bounds the memory their pictures take while being made. */
const AT_ONCE = 2;
/** The most pixels one page's picture may have. */
const MAX_PIXELS = 60_000_000;
/** The longest side a picture may have; browsers cannot make arbitrarily long canvases. */
const MAX_SIDE = 16_384;

/** Removes the pages left in the document by the last print job, if any. */
let removeLast: (() => void) | null = null;

/** The dpi a page will really be drawn at: lower than asked for if it is too large for that. */
export function drawingDpi(page: PageInfo, dpi: number): number {
  const inches = [page.width / 72, page.height / 72];
  return Math.min(dpi, Math.sqrt(MAX_PIXELS / (inches[0] * inches[1])), MAX_SIDE / Math.max(...inches));
}

/** Put a drawn page's strips together into a PNG. Closes the strips' bitmaps. */
async function toPng(picture: RenderedPage): Promise<Blob> {
  const [left, top, right, bottom] = picture.area;
  const canvas = document.createElement("canvas");
  try {
    canvas.width = right - left;
    canvas.height = bottom - top;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("There is not enough memory to draw the page");
    for (const strip of picture.strips) {
      if (strip.bitmap) {
        context.drawImage(strip.bitmap, strip.left - left, strip.top - top);
      } else if (strip.pixels) {
        const image = new ImageData(new Uint8ClampedArray(strip.pixels), strip.width, strip.height);
        context.putImageData(image, strip.left - left, strip.top - top);
      }
    }
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error("There is not enough memory to draw the page"))),
        "image/png",
      ),
    );
  } finally {
    for (const strip of picture.strips) strip.bitmap?.close();
    // Gives the canvas's memory back at once rather than when it is collected.
    canvas.width = canvas.height = 0;
  }
}

/** A length in points as CSS, without a long tail of decimals. */
const pt = (value: number) => `${Math.round(value * 100) / 100}pt`;

/**
 * Give each sheet its page's own paper size and orientation, through a named
 * @page rule for each distinct size. The unnamed rule is for a browser that
 * ignores named pages: every sheet then gets the first page's size.
 */
function pageRules(pages: PrintPage[]): { css: string; names: string[] } {
  const sizes = new Map<string, string>();
  const names = pages.map((page) => {
    const size = `${pt(page.width)} ${pt(page.height)}`;
    let name = sizes.get(size);
    if (!name) sizes.set(size, (name = `p${sizes.size}`));
    return name;
  });
  const rules = [...sizes].map(([size, name]) => `@page ${name} { size: ${size}; margin: 0; }`);
  const first = sizes.keys().next().value;
  return { css: [`@page { size: ${first}; margin: 0; }`, ...rules].join("\n"), names };
}

/**
 * Open the print dialog, and call `remove` once it is finished with. Most
 * browsers say so with `afterprint`. In case one does not, the pages are also
 * removed at the next click or key press, which cannot reach the page while
 * the print dialog is up. A timer could remove them while they were still
 * being printed.
 */
function openPrintDialog(remove: () => void, signal: AbortSignal) {
  const inputs = ["pointerdown", "keydown"] as const;
  let timer = 0;
  const done = () => {
    clearTimeout(timer);
    window.removeEventListener("afterprint", done);
    for (const type of inputs) window.removeEventListener(type, done, true);
    if (removeLast === done) removeLast = null;
    remove();
  };
  removeLast = done;
  if (signal.aborted) return done();
  window.addEventListener("afterprint", done);
  try {
    window.print();
  } catch (err) {
    done();
    throw err;
  }
  // Not at once: the click or key that started printing may still be arriving.
  if (removeLast === done) {
    timer = window.setTimeout(() => {
      for (const type of inputs) window.addEventListener(type, done, true);
    }, 1000);
  }
}

/**
 * Print `pages`, in the order given. `onProgress` is told how many are ready.
 * Resolves once the print dialog has been opened, with notes on anything that
 * was not done as asked. Rejects with an "AbortError" if `signal` aborts
 * first, leaving nothing behind.
 */
export async function printPages(
  engine: EngineClient,
  pages: PrintPage[],
  options: PrintOptions,
  onProgress: (done: number, total: number) => void,
  signal: AbortSignal,
): Promise<string[]> {
  if (!pages.length) throw new Error("There are no pages to print");
  signal.throwIfAborted();
  removeLast?.();

  const notes: string[] = [];
  const urls: string[] = [];
  const job = document.createElement("div");
  job.className = "print-job";
  const style = document.createElement("style");
  const { css, names } = pageRules(pages);
  style.textContent = css;

  const remove = () => {
    job.remove();
    style.remove();
    // A job given up can finish after the next one has started.
    if (!document.querySelector(".print-job")) document.body.classList.remove("print-active");
    for (const url of urls.splice(0)) URL.revokeObjectURL(url);
  };
  // Stops the other pages being drawn when one of them fails.
  const failed = new AbortController();
  const stop = AbortSignal.any([signal, failed.signal]);

  // Every sheet is made first, so the pages stay in order however their pictures arrive.
  const sheets = pages.map((page, i) => {
    const sheet = job.appendChild(document.createElement("div"));
    sheet.className = `print-sheet print-${options.scale}`;
    sheet.style.setProperty("page", names[i]);
    // A point short of the paper, so that rounding never spills onto a blank sheet.
    sheet.style.width = pt(page.width);
    sheet.style.height = pt(page.height - 1);
    return sheet;
  });
  document.head.append(style);
  document.body.append(job);
  document.body.classList.add("print-active");

  let next = 0;
  let done = 0;
  const work = async () => {
    while (next < pages.length) {
      const i = next++;
      const page = pages[i];
      const dpi = drawingDpi(page, options.dpi);
      if (dpi < options.dpi) {
        notes.push(`Page ${page.index + 1} is very large. The program draws it at ${Math.floor(dpi)} dpi, not ${options.dpi} dpi.`);
      }
      const picture = await engine.render(page.index, dpi / 72, page, stop);
      // The job may have been given up while this page was being drawn.
      if (stop.aborted) picture?.strips.forEach((strip) => strip.bitmap?.close());
      stop.throwIfAborted();
      if (!picture) throw new Error(`The program cannot draw page ${page.index + 1}`);
      const blob = await toPng(picture);
      stop.throwIfAborted();
      const image = new Image();
      image.alt = `Page ${page.index + 1}`;
      // "fit" takes its size from print.css.
      if (options.scale === "actual") {
        image.style.width = pt(page.width);
        image.style.height = pt(page.height);
      }
      const url = URL.createObjectURL(blob);
      urls.push(url);
      image.src = url;
      sheets[i].append(image);
      await image.decode();
      stop.throwIfAborted();
      onProgress(++done, pages.length);
    }
  };

  try {
    onProgress(0, pages.length);
    await Promise.all(
      Array.from({ length: Math.min(AT_ONCE, pages.length) }, () =>
        work().catch((err) => {
          failed.abort(err);
          throw err;
        }),
      ),
    );
    signal.throwIfAborted();
  } catch (err) {
    remove();
    throw err;
  }
  openPrintDialog(remove, signal);
  return notes;
}
