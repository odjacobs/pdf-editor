// Times two actions in the app's own UI, for comparison with Acrobat: going
// to the last page, and the redraw after zooming in one step. The time is
// from the key press to the last picture drawn: 'onScreen' counts the pages
// in view, 'all' also the pages kept ready just off screen.
// The clock starts at the key event inside the page, so the time it takes
// the test driver to deliver the key is not counted.
// Usage: npm run bench:ui, which builds the app as it ships and serves it.
// (The development server works too, but React is several times slower there.)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const corpus = path.join(path.dirname(fileURLToPath(import.meta.url)), "corpus");
const files = ["form-200.pdf", "text-5000.pdf", "scan-500mb.pdf", "vector-sheet.pdf"].filter((f) => fs.existsSync(path.join(corpus, f)));
const serve = process.argv.includes("--serve");
const base = process.argv.find((a) => a.startsWith("http")) ?? "http://localhost:4173";
let server;
if (serve) {
  const { preview } = await import("vite");
  server = await preview({ build: { outDir: path.join(corpus, "..", ".out", "dist") }, preview: { port: 4173, strictPort: true }, logLevel: "warn" });
  // The benchmark files, streamed from disk.
  server.middlewares.stack.unshift({
    route: "/corpus",
    handle: (req, res, next) => {
      const target = path.join(corpus, path.basename(decodeURIComponent(req.url.split("?")[0])));
      if (!fs.existsSync(target)) return next();
      res.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": fs.statSync(target).size });
      fs.createReadStream(target).pipe(res);
    },
  });
}
const browser = await chromium.launch();
const results = {};
for (const file of files) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const started = Date.now();
  // The file is opened the way a dropped file is.
  await page.goto(base);
  await page.locator(".app").waitFor();
  await page.evaluate(async (name) => {
    const blob = await (await fetch(name)).blob();
    const data = new DataTransfer();
    data.items.add(new File([blob], name.split("/").pop(), { type: "application/pdf" }));
    document.querySelector(".app").dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
  }, (serve ? "/corpus/" : "/bench/corpus/") + file);
  await page.waitForFunction(() => /\/ [1-9]/.test(document.querySelector(".page-nav")?.textContent ?? ""), null, { timeout: 120_000 });
  await page.waitForFunction(() => [...document.querySelectorAll(".viewer canvas")].some((c) => c.width > 0), null, { timeout: 60_000 });
  const pages = Number((await page.locator(".page-nav").textContent()).replace(/\D/g, ""));
  await page.waitForTimeout(3000);
  await page.evaluate(() => {
    window.__draws = [];
    window.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === "=") window.__t0 = performance.now(); }, true);
    for (const name of ["drawImage", "putImageData"]) {
      const original = CanvasRenderingContext2D.prototype[name];
      CanvasRenderingContext2D.prototype[name] = function (...args) {
        if (this.canvas.closest(".viewer")) {
          // Whether the picture is one the user can see, or of a page just off screen.
          const box = this.canvas.getBoundingClientRect();
          const view = document.querySelector(".viewer").getBoundingClientRect();
          const seen = box.bottom > view.top && box.top < view.bottom;
          window.__draws.push([performance.now(), seen]);
        }
        return original.apply(this, args);
      };
    }
  });
  /** Press keys, then report when the viewer last drew, in ms after the press. */
  const timed = async (press) => {
    await page.evaluate(() => { window.__draws = []; });
    await press();
    await page.waitForTimeout(3000);
    return page.evaluate(() => {
      const last = (draws) => (draws.length ? Math.round(Math.max(...draws.map((d) => d[0])) - window.__t0) : null);
      return { onScreen: last(window.__draws.filter((d) => d[1])), all: last(window.__draws), draws: window.__draws.length };
    });
  };
  const out = { pages };
  if (pages > 1) {
    await page.locator(".page-nav input").fill(String(pages));
    out.jumpToLastPage = await timed(() => page.locator(".page-nav input").press("Enter"));
    await page.locator(".page-nav input").blur();
  }
  out.zoomRedraw = await timed(() => page.keyboard.press("Control+="));
  results[file] = out;
  console.log(file, JSON.stringify(out), "(whole run " + (Date.now() - started) + " ms)");
  await page.close();
}
await browser.close();
await server?.close();
