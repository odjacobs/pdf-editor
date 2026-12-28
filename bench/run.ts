/// Times the engine on each file in bench/corpus and writes the numbers to
/// bench/results. Each file is measured in its own process, so one file's
/// memory use does not show up in the next one's. Creating and converting
/// (Tier 7) is measured in a second process for each file, for the same reason.
/// Usage: npm run bench -- [label] [--only=text]
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as mupdf from "mupdf";
import { createEngine } from "../src/engine/engine";
import type { RandomAccess } from "../src/engine/revisions";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.basename(here) === ".out" ? path.dirname(here) : here;
const corpus = path.join(root, "corpus");

export interface Measurement {
  file: string;
  sizeMb: number;
  pages: number;
  /** Milliseconds, except where the name says otherwise. */
  readFile: number;
  open: number;
  firstPage: number;
  lastPage: number;
  /** Median over ten pages spread through the document. */
  jumpToPage: number;
  /** Re-render of one page at four times the size (capped as the viewer caps it). */
  zoom: number;
  /** Median time to extract one page's text; stands in for search until the engine has one. */
  textPerPage: number;
  /** textPerPage times the page count. */
  textWholeDoc: number;
  annotate: number;
  save: number;
  /** Megabytes written to disk by the save. */
  savedMb: number;
  saveKind: "whole" | "append";
  undo: number;
  peakRssMb: number;
  error?: string;
}

/**
 * Creating and converting, timed in a process of its own. "100" in a name:
 * over the first hundred pages, or all of them when there are fewer.
 * Reading scanned pages is not here but for drawing the page to read:
 * the reading itself is Tesseract's, outside the engine.
 */
export interface Converting {
  toText100: number;
  toWord100: number;
  toExcel100: number;
  toPowerPoint100: number;
  /** One page as a PNG at 150 pixels to the inch; median of three pages. */
  toPicture: number;
  /** A PDF made of that one picture. */
  fromPicture: number;
  /** Which of the hundred pages want reading. */
  ocrPlan100: number;
  /** One page drawn for the reader at 300 pixels to the inch; median of three pages. */
  ocrInput: number;
  spaceUsed: number;
  /** The whole document made smaller: pictures to 96 pixels to the inch, photographs as JPEG, fonts cut down, nothing unused kept. */
  optimize: number;
  optimizedMb: number;
  checkStandard: number;
  /** A PDF/A-2b copy of the whole document; absent when it cannot be made, with the reason in `standardRefused`. */
  toStandard?: number;
  standardRefused?: string;
  convertPeakRssMb: number;
  convertError?: string;
}

const MAX_PIXELS = 16_000_000;
const IN_MEMORY_LIMIT = 48 * 1024 * 1024;
/** How long one file may take before it is recorded as a failure. */
const TIMEOUT_MS = 180_000;
/** The same for creating and converting, which works through whole documents. */
const CONVERT_TIMEOUT_MS = 600_000;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

function measure(file: string): Measurement {
  let peak = 0;
  const sample = () => (peak = Math.max(peak, process.memoryUsage().rss));
  const time = <T>(run: () => T, step = ""): [number, T] => {
    if (step) console.log("STEP " + step);
    const start = performance.now();
    const result = run();
    const took = performance.now() - start;
    sample();
    return [Math.round(took * 10) / 10, result];
  };
  mupdf.setLog({ error() {}, warning() {} } as never);
  const engine = createEngine(mupdf);
  const m = { file: path.basename(file), sizeMb: fs.statSync(file).size / 1048576 } as Measurement;
  // As in the app: a small file is read into memory, a large one is read from disk as needed.
  const size = fs.statSync(file).size;
  let source: Uint8Array | RandomAccess;
  [m.readFile, source] = time((): Uint8Array | RandomAccess => {
    if (size <= IN_MEMORY_LIMIT) return new Uint8Array(fs.readFileSync(file));
    const fd = fs.openSync(file, "r");
    return { size, read: (into, offset, length, position) => fs.readSync(fd, into, offset, length, position) };
  }, "readFile");
  const [open, info] = time(() => engine.open(source), "open");
  m.open = open;
  m.pages = info.pages.length;
  const render = (index: number, scale: number) => {
    const page = info.pages[index];
    const pixels = page.width * page.height * scale * scale;
    if (pixels > MAX_PIXELS) scale *= Math.sqrt(MAX_PIXELS / pixels);
    return time(() => engine.renderPage(index, scale), "render page " + (index + 1))[0];
  };
  m.firstPage = render(0, 2);
  m.lastPage = render(m.pages - 1, 2);
  const spread = Array.from({ length: 10 }, (_, i) => Math.floor(((i + 0.5) * m.pages) / 10));
  m.jumpToPage = median(spread.map((p) => render(p, 2)));
  m.zoom = render(spread[5], 8);
  m.textPerPage = median(
    spread.map((p) => time(() => engine.selectText(p, [0, 0], [info.pages[p].width, info.pages[p].height]), "text of page " + (p + 1))[0]),
  );
  m.textWholeDoc = Math.round(m.textPerPage * m.pages);
  [m.annotate] = time(
    () => engine.addAnnotation(0, { type: "Square", rect: [50, 50, 150, 100], color: [1, 0, 0], width: 2 }),
    "annotate",
  );
  const [save, saved] = time(() => engine.save(), "save");
  m.save = save;
  m.savedMb = (saved.bytes ?? saved.append!.tail).length / 1048576;
  m.saveKind = saved.bytes ? "whole" : "append";
  [m.undo] = time(() => engine.undo(), "undo");
  m.peakRssMb = peak / 1048576;
  return m;
}

function measureConverting(file: string): Converting {
  let peak = 0;
  let doing = "open";
  const time = <T>(run: () => T, step: string): [number, T] => {
    doing = step;
    console.log("STEP " + step);
    const start = performance.now();
    const result = run();
    const took = performance.now() - start;
    peak = Math.max(peak, process.memoryUsage().rss);
    return [Math.round(took * 10) / 10, result];
  };
  mupdf.setLog({ error() {}, warning() {} } as never);
  const engine = createEngine(mupdf);
  const size = fs.statSync(file).size;
  let source: Uint8Array | RandomAccess;
  if (size <= IN_MEMORY_LIMIT) source = new Uint8Array(fs.readFileSync(file));
  else {
    const fd = fs.openSync(file, "r");
    source = { size, read: (into, offset, length, position) => fs.readSync(fd, into, offset, length, position) };
  }
  const m = {} as Converting;
  // What was measured before a step failed is kept, with the step and why.
  try {
    const info = engine.open(source);
    const count = info.pages.length;
    const hundred = Array.from({ length: Math.min(100, count) }, (_, i) => i);
    const three = [0, Math.floor(count / 2), count - 1];
    [m.toText100] = time(() => engine.exportText(hundred, { between: "formFeed" }), "text");
    [m.toWord100] = time(() => engine.exportWord(hundred, { layout: "flow", headers: true }), "Word");
    [m.toExcel100] = time(() => engine.exportExcel(hundred, { sheets: "pages", typed: true }), "Excel");
    [m.toPowerPoint100] = time(() => engine.exportPowerPoint(hundred, { slides: "editable" }), "PowerPoint");
    let picture: Uint8Array = new Uint8Array();
    m.toPicture = median(three.map((p) => { const [took, png] = time(() => engine.exportImage(p, { format: "png", dpi: 150 }), "picture of page " + (p + 1)); picture = png; return took; }));
    [m.fromPicture] = time(() => engine.pdfFromImages([{ bytes: picture }], { page: "image" }), "PDF from a picture");
    [m.ocrPlan100] = time(() => engine.ocrPlan(hundred), "pages to read");
    m.ocrInput = median(three.map((p) => time(() => engine.ocrInput(p, 300), "page " + (p + 1) + " drawn for reading")[0]));
    [m.spaceUsed] = time(() => engine.spaceUsed(), "space used");
    const [optimize, smaller] = time(() => engine.optimize({ downsample: { above: 144, to: 96 }, jpegQuality: 60, subsetFonts: true, removeUnused: true }), "optimize");
    m.optimize = optimize;
    m.optimizedMb = smaller.bytes.length / 1048576;
    [m.checkStandard] = time(() => engine.checkStandard("PDF/A-2b"), "check PDF/A-2b");
    const [toStandard, made] = time(() => engine.convertToStandard({ standard: "PDF/A-2b", allowLoss: true }), "convert to PDF/A-2b");
    if (made.bytes) m.toStandard = toStandard;
    else m.standardRefused = made.remaining.map((problem) => problem.rule).join(", ");
  } catch (err) {
    m.convertError = doing + ": " + String((err as Error).message ?? err);
  }
  m.convertPeakRssMb = peak / 1048576;
  return m;
}

const fileArg = process.argv.find((a) => a.startsWith("--file="));
const convertArg = process.argv.find((a) => a.startsWith("--convert="));
if (convertArg) {
  try {
    console.log("RESULT " + JSON.stringify(measureConverting(convertArg.slice(10))));
  } catch (err) {
    console.log("RESULT " + JSON.stringify({ convertError: String((err as Error).message ?? err) }));
  }
} else if (fileArg) {
  const file = fileArg.slice(7);
  try {
    console.log("RESULT " + JSON.stringify(measure(file)));
  } catch (err) {
    console.log("RESULT " + JSON.stringify({ file: path.basename(file), error: String((err as Error).message ?? err) }));
  }
} else {
  const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7).split(",");
  const label = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "run";
  const files = fs
    .readdirSync(corpus)
    .filter((f) => f.endsWith(".pdf") && (!only || only.some((o) => f.startsWith(o))))
    .sort();
  if (!files.length) throw new Error("No corpus files. Run: npm run bench:corpus");
  const results: (Measurement & Partial<Converting>)[] = [];
  /** One measurement of one file in a process of its own; `failed` makes the result of one that died or ran out of time. */
  const child = (arg: string, timeout: number, failed: (why: string) => object) => {
    let out = "";
    try {
      out = execFileSync(process.execPath, [fileURLToPath(import.meta.url), arg], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 26, timeout });
    } catch (err) {
      const got = String((err as { stdout?: string }).stdout ?? "");
      const step = got.split("\n").filter((l) => l.startsWith("STEP ")).pop()?.slice(5) ?? "start";
      const why = (err as { code?: string }).code === "ETIMEDOUT" ? "gave up after " + timeout / 1000 + " s" : "process died";
      out = "RESULT " + JSON.stringify(failed(why + " during: " + step));
    }
    return JSON.parse(out.split("\n").find((l) => l.startsWith("RESULT "))!.slice(7));
  };
  for (const f of files) {
    const core = child("--file=" + path.join(corpus, f), TIMEOUT_MS, (error) => ({ file: f, error })) as Measurement;
    const converting = core.error ? {} : (child("--convert=" + path.join(corpus, f), CONVERT_TIMEOUT_MS, (convertError) => ({ convertError })) as Partial<Converting>);
    results.push({ ...core, ...converting });
  }
  const dir = path.join(root, "results");
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
  const outFile = path.join(dir, stamp + "-" + label + ".json");
  fs.writeFileSync(outFile, JSON.stringify({ label, when: new Date().toISOString(), node: process.version, results }, null, 2));
  const cols: (keyof Measurement)[] = ["sizeMb", "pages", "open", "firstPage", "lastPage", "jumpToPage", "zoom", "textWholeDoc", "annotate", "save", "savedMb", "undo", "peakRssMb"];
  console.log(["file".padEnd(18), ...cols.map((c) => c.padStart(12))].join(""));
  for (const r of results) {
    if (r.error) console.log(r.file.padEnd(18) + "  FAILED: " + r.error);
    else console.log([r.file.padEnd(18), ...cols.map((c) => String(Math.round((r[c] as number) * 10) / 10).padStart(12))].join(""));
  }
  const converting: (keyof Converting)[] = ["toText100", "toWord100", "toExcel100", "toPowerPoint100", "toPicture", "fromPicture", "ocrPlan100", "ocrInput", "spaceUsed", "optimize", "optimizedMb", "checkStandard", "toStandard", "convertPeakRssMb"];
  console.log("\nCreating and converting\n" + ["file".padEnd(18), ...converting.map((c) => c.replace("convertPeak", "peak").padStart(16))].join(""));
  for (const r of results) {
    if (r.error) continue;
    console.log([r.file.padEnd(18), ...converting.map((c) => (r[c] === undefined ? (r.convertError ? "-" : "refused") : String(Math.round((r[c] as number) * 10) / 10)).padStart(16))].join(""));
    if (r.convertError) console.log(" ".repeat(18) + "  FAILED at " + r.convertError);
  }
  console.log("\nWritten to " + path.relative(process.cwd(), outFile));

  // Budgets: the tier is not done while any of these is exceeded.
  const budgets = JSON.parse(fs.readFileSync(path.join(root, "budgets.json"), "utf8")) as {
    defaults: Record<string, number>;
    files: Record<string, Record<string, number>>;
  };
  const over: string[] = [];
  for (const r of results) {
    if (r.error) {
      over.push(r.file + ": " + r.error);
      continue;
    }
    if (r.convertError) over.push(r.file + ": creating and converting: " + r.convertError);
    const own = Object.entries(budgets.files).find(([prefix]) => r.file.startsWith(prefix))?.[1] ?? {};
    for (const [metric, most] of Object.entries({ ...budgets.defaults, ...own })) {
      const got = r[metric as keyof Measurement] as number | undefined;
      // A measurement that was not taken (a conversion refused, or converting failed and is reported above) has no budget to meet.
      if (got !== undefined && got > most) over.push(r.file + ": " + metric + " is " + Math.round(got) + ", budget " + most);
    }
  }
  const baseline = JSON.parse(fs.readFileSync(path.join(root, "acrobat-baseline.json"), "utf8")) as {
    files: Record<string, Record<string, number | null>>;
  };
  const measured = Object.entries(baseline.files).filter(([, m]) => Object.values(m).some((v) => v !== null));
  if (!measured.length) console.log("Acrobat's times are not recorded yet (bench/acrobat-baseline.json).");
  for (const [file, m] of measured) console.log("Acrobat, " + file + ": " + JSON.stringify(m));
  if (over.length) {
    console.log("\nOver budget:\n  " + over.join("\n  "));
    process.exitCode = 1;
  } else {
    console.log("All within budget.");
  }
}
