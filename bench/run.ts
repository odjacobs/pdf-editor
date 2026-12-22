/// Times the engine on each file in bench/corpus and writes the numbers to
/// bench/results. Each file is measured in its own process, so one file's
/// memory use does not show up in the next one's.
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

const MAX_PIXELS = 16_000_000;
const IN_MEMORY_LIMIT = 48 * 1024 * 1024;
/** How long one file may take before it is recorded as a failure. */
const TIMEOUT_MS = 180_000;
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

const fileArg = process.argv.find((a) => a.startsWith("--file="));
if (fileArg) {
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
  const results: Measurement[] = [];
  for (const f of files) {
    let out = "";
    try {
      out = execFileSync(process.execPath, [fileURLToPath(import.meta.url), "--file=" + path.join(corpus, f)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 1 << 26,
        timeout: TIMEOUT_MS,
      });
    } catch (err) {
      const got = String((err as { stdout?: string }).stdout ?? "");
      const step = got.split("\n").filter((l) => l.startsWith("STEP ")).pop()?.slice(5) ?? "start";
      const why = (err as { code?: string }).code === "ETIMEDOUT" ? "gave up after " + TIMEOUT_MS / 1000 + " s" : "process died";
      out = "RESULT " + JSON.stringify({ file: f, error: why + " during: " + step });
    }
    const line = out.split("\n").find((l) => l.startsWith("RESULT "));
    results.push(JSON.parse(line!.slice(7)));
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
    const own = Object.entries(budgets.files).find(([prefix]) => r.file.startsWith(prefix))?.[1] ?? {};
    for (const [metric, most] of Object.entries({ ...budgets.defaults, ...own })) {
      const got = r[metric as keyof Measurement] as number;
      if (got > most) over.push(r.file + ": " + metric + " is " + Math.round(got) + ", budget " + most);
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
