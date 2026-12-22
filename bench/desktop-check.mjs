// Drives the real desktop app: opens a small and a large file by path,
// edits, saves in place, undoes, and reports the times and what reached the
// disk. The files are changed, so give it copies.
//
// Start the app first with its debugging port open (PowerShell):
//   $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=9223"; npm run tauri -- dev
// then: node bench/desktop-check.mjs <copy of a large pdf> <copy of a small pdf>
import fs from "node:fs";
import { chromium } from "@playwright/test";
const [big, small] = process.argv.slice(2);
const browser = await chromium.connectOverCDP("http://127.0.0.1:9223");
const page = browser.contexts()[0].pages()[0];
const errors = [];
page.on("console", (m) => m.type() === "error" && errors.push(m.text().slice(0, 300)));
page.on("pageerror", (e) => errors.push(String(e).slice(0, 300)));
const status = () => page.locator(".status").textContent();
const waitStatus = async (test, ms = 60000) => { const t = Date.now(); while (!test(await status().catch(() => ""))) { if (Date.now() - t > ms) throw new Error("status stayed: " + (await status().catch(() => "?")) + " | " + (await page.locator(".banner, [role=alert]").allTextContents().catch(() => [])).join(";")); await page.waitForTimeout(20); } return Date.now() - t; };
const drawn = () => page.waitForFunction(() => [...document.querySelectorAll(".viewer canvas")].some((c) => c.width > 0), null, { timeout: 60000 });
const draw = async () => {
  await page.locator('nav.rail .rail-item > button[aria-label="Draw"]').first().click();
  const box = await page.locator(".viewer .page").first().boundingBox();
  await page.mouse.move(box.x + 150, box.y + 200); await page.mouse.down(); await page.mouse.move(box.x + 300, box.y + 260, { steps: 5 }); await page.mouse.up();
  await waitStatus((s) => s.includes("unsaved"), 20000);
};
const save = async (file) => {
  const before = fs.statSync(file); const t = Date.now();
  await page.keyboard.press("Control+s");
  let after = before;
  while (after.size === before.size && after.mtimeMs === before.mtimeMs && Date.now() - t < 180000) { await page.waitForTimeout(5); after = fs.statSync(file); }
  const ms = Date.now() - t;
  await waitStatus((s) => !s.includes("unsaved"), 180000);
  return { ms, grew: after.size - before.size, size: after.size };
};
console.log("desktop:", await page.evaluate(() => "__TAURI_INTERNALS__" in window), page.url());
try {
for (const [label, file] of [["small", small], ["big", big]]) {
  const original = fs.statSync(file).size;
  const t0 = Date.now();
  await page.evaluate((p) => window.__openPath(p), file);
  await waitStatus((s) => s.trim() === file.split(/[\\/]/).pop());
  await drawn();
  console.log(label, "opened and drawn in", Date.now() - t0, "ms;", await page.locator(".page-nav").textContent());
  await draw();
  console.log(label, "save 1:", JSON.stringify(await save(file)));
  await page.keyboard.press("Control+z");
  await page.waitForTimeout(500);
  console.log(label, "after undo:", await status());
  await page.keyboard.press("Control+Shift+z");
  await waitStatus((s) => !s.includes("unsaved") || true, 1000);
  await draw();
  console.log(label, "save 2:", JSON.stringify(await save(file)), "original", original);
  // Save As to a new file beside it, then an edit saved to that file.
  const copy = file.replace(/\.pdf$/, "-copy.pdf");
  fs.rmSync(copy, { force: true });
  await draw();
  let t = Date.now();
  const ok = await page.evaluate((p) => window.__saveAs(p), copy);
  console.log(label, "save as:", ok, Date.now() - t, "ms; copy", fs.statSync(copy).size, "original now", fs.statSync(file).size, "status", await status());
  await draw();
  console.log(label, "save to the copy:", JSON.stringify(await save(copy)), "original unchanged at", fs.statSync(file).size);
  await page.locator(".viewer").hover(); await page.mouse.wheel(0, 3000); await page.waitForTimeout(800);
  await drawn();
}
} catch (e) { console.log("FAILED:", String(e).slice(0, 400)); }
console.log("reader:", await page.evaluate(() => typeof window.chrome?.webview));
console.log("errors:", JSON.stringify(errors));
await browser.close();