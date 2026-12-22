// Times two actions in the app's own UI, for comparison with Acrobat: going
// to the last page, and the redraw after zooming in one step. The time is
// from the key press to the last picture drawn in the viewer.
// Usage: npm run dev (in another terminal), then node bench/ui-timing.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const corpus = path.join(path.dirname(fileURLToPath(import.meta.url)), "corpus");
const files = ["form-200.pdf", "text-5000.pdf", "scan-500mb.pdf", "vector-sheet.pdf"].filter((f) => fs.existsSync(path.join(corpus, f)));
const browser = await chromium.launch();
const results = {};
for (const file of files) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const started = Date.now();
  await page.goto("http://localhost:1420/?open=/bench/corpus/" + file);
  await page.waitForFunction(() => /\/ [1-9]/.test(document.querySelector(".page-nav")?.textContent ?? ""), null, { timeout: 120_000 });
  await page.waitForFunction(() => [...document.querySelectorAll(".viewer canvas")].some((c) => c.width > 0), null, { timeout: 60_000 });
  const pages = Number((await page.locator(".page-nav").textContent()).replace(/\D/g, ""));
  await page.waitForTimeout(3000);
  await page.evaluate(() => {
    window.__draws = [];
    for (const name of ["drawImage", "putImageData"]) {
      const original = CanvasRenderingContext2D.prototype[name];
      CanvasRenderingContext2D.prototype[name] = function (...args) {
        if (this.canvas.closest(".viewer")) window.__draws.push(performance.now());
        return original.apply(this, args);
      };
    }
  });
  /** Press keys, then report when the viewer last drew, in ms after the press. */
  const timed = async (press) => {
    await page.evaluate(() => { window.__draws = []; window.__t0 = performance.now(); });
    await press();
    await page.waitForTimeout(4000);
    return page.evaluate(() => (window.__draws.length ? Math.round(Math.max(...window.__draws) - window.__t0) : null));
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
