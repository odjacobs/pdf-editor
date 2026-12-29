/// Straightening scanned pages, in a real browser: the tilt of each page is
/// measured, the user sees and can change the angles, and the pages are level
/// afterwards.
import fs from "node:fs";
import * as mupdf from "mupdf";
import { expect, test, type Page } from "@playwright/test";
import { measureTilt } from "../src/engine/deskew";

const SHOTS = "bench/.out/straighten";
const WORDS = "the quick brown fox jumps over the lazy dog and then it runs back to the farm before the rain starts again";

/** Lines of text, shown tilted clockwise by `degrees`; with no lines, a blank page. */
function sheet(degrees: number, lines = 36): string {
  const [cos, sin] = [Math.cos((-degrees * Math.PI) / 180), Math.sin((-degrees * Math.PI) / 180)];
  const n = (v: number) => v.toFixed(6);
  const text = Array.from({ length: lines }, (_, i) => `BT /F1 11 Tf 72 ${702 - i * 17} Td (${WORDS.slice((i * 7) % 20, 60 + ((i * 13) % 40))}) Tj ET\n`).join("");
  return `q ${n(cos)} ${n(sin)} ${n(-sin)} ${n(cos)} ${n(306 - cos * 306 + sin * 396)} ${n(396 - sin * 306 - cos * 396)} cm\n${text}Q\n`;
}

function textPdf(sheets: string[]): Buffer {
  const doc = new mupdf.PDFDocument();
  const fonts = doc.newDictionary();
  fonts.put("F1", doc.addSimpleFont(new mupdf.Font("Helvetica")));
  for (const content of sheets) {
    const resources = doc.newDictionary();
    resources.put("Font", fonts);
    doc.insertPage(-1, doc.addPage([0, 0, 612, 792], 0, resources, content));
  }
  return Buffer.from(doc.saveToBuffer("").asUint8Array());
}

/** The same pages as images only, as a scanner gives them; `copies` of each. */
function imagePdf(source: Buffer, copies = 1): Buffer {
  const from = mupdf.Document.openDocument(source, "application/pdf");
  const doc = new mupdf.PDFDocument();
  for (let i = 0; i < from.countPages(); i++) {
    const pixmap = from.loadPage(i).toPixmap(mupdf.Matrix.scale(200 / 72, 200 / 72), mupdf.ColorSpace.DeviceGray, false, false);
    const image = doc.addImage(new mupdf.Image(pixmap));
    for (let k = 0; k < copies; k++) {
      const resources = doc.newDictionary();
      const images = doc.newDictionary();
      images.put("Im", image);
      resources.put("XObject", images);
      doc.insertPage(-1, doc.addPage([0, 0, 612, 792], 0, resources, "q 612 0 0 792 0 0 cm /Im Do Q"));
    }
  }
  return Buffer.from(doc.saveToBuffer("compress").asUint8Array());
}

async function open(page: Page, bytes: Buffer, pages: number) {
  await page.addInitScript(() => {
    for (const name of ["showSaveFilePicker", "showOpenFilePicker", "showDirectoryPicker"]) delete (window as unknown as Record<string, unknown>)[name];
  });
  const errors: string[] = [];
  page.on("console", (msg) => msg.type() === "error" && errors.push(msg.text()));
  page.on("pageerror", (err) => errors.push(String(err)));
  await page.route((url) => url.pathname === "/dev/straighten.pdf", (route) => route.fulfill({ body: bytes, contentType: "application/pdf" }));
  await page.goto("/?open=/dev/straighten.pdf");
  await expect(page.locator(".page-nav")).toContainText(`/ ${pages}`, { timeout: 45_000 });
  await expect.poll(() => page.locator(".viewer canvas").first().evaluate((c: HTMLCanvasElement) => c.width), { timeout: 30_000 }).toBeGreaterThan(0);
  return errors;
}

const dialog = (page: Page) => page.getByRole("dialog");
const button = (page: Page, name: string) => dialog(page).getByRole("button", { name, exact: true });
const rows = (page: Page) => dialog(page).locator("tbody tr");
const typed = (page: Page) => dialog(page).locator("tbody input").evaluateAll((all) => all.map((i) => (i as HTMLInputElement).value));

async function start(page: Page) {
  await page.getByRole("toolbar", { name: "Document" }).getByRole("button", { name: "Pages", exact: true }).click();
  await page.getByRole("menuitem", { name: /Straighten pages/ }).click();
  await expect(button(page, "Measure the tilt")).toBeVisible();
}

/** The tilt of each page as it is now, measured on a saved copy; null for a page with no clear angle. */
async function tilts(page: Page): Promise<(number | null)[]> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const [download] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("Control+s")]);
  const doc = mupdf.Document.openDocument(fs.readFileSync(await download.path()), "application/pdf");
  return Array.from({ length: doc.countPages() }, (_, i) => {
    const pixmap = doc.loadPage(i).toPixmap(mupdf.Matrix.scale(100 / 72, 100 / 72), mupdf.ColorSpace.DeviceGray, false, false);
    const [width, height, stride] = [pixmap.getWidth(), pixmap.getHeight(), pixmap.getStride()];
    const from = pixmap.getPixels();
    const pixels = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) pixels.set(from.subarray(y * stride, y * stride + width), y * width);
    return measureTilt({ pixels, width, height })?.degrees ?? null;
  });
}

async function shot(page: Page, name: string) {
  await page.waitForTimeout(700);
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

const undo = async (page: Page) => {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.locator(".viewer").hover();
  await page.keyboard.press("Control+z");
};

test("tilted images of pages are made level, and undo restores them", async ({ page }) => {
  const errors = await open(page, imagePdf(textPdf([sheet(3.1), sheet(0), sheet(0, 0), sheet(-2.3)])), 4);
  await start(page);
  await shot(page, "1-select");
  await button(page, "Measure the tilt").click();
  await expect(rows(page)).toHaveCount(4);
  const found = await typed(page);
  expect(Math.abs(Number(found[0]) - 3.1)).toBeLessThan(0.15);
  expect(Math.abs(Number(found[1]))).toBeLessThan(0.1);
  expect(found[2]).toBe("");
  expect(Math.abs(Number(found[3]) + 2.3)).toBeLessThan(0.15);
  await expect(dialog(page)).toContainText("4 pages. The program will straighten 2 pages. 1 page is already straight. 1 page has no clear angle.");
  await expect(rows(page).nth(1)).toContainText("Already straight");
  await expect(rows(page).nth(2)).toContainText("No clear angle");
  // The preview shows the first page that changes, turned against its tilt.
  await expect(dialog(page).locator("figcaption")).toHaveText("Preview of page 1 after the change");
  await expect(dialog(page).locator(".straighten-turn")).toHaveAttribute("style", new RegExp(`rotate\\(-${found[0].replace(".", "\\.")}deg\\)`));
  await expect.poll(() => dialog(page).locator(".straighten-turn canvas").evaluate((c: HTMLCanvasElement) => c.width)).toBeGreaterThan(0);
  await shot(page, "2-review");
  await dialog(page).getByLabel("Tilt of page 4 in degrees").focus();
  await expect(dialog(page).locator("figcaption")).toHaveText("Preview of page 4 after the change");

  await button(page, "Straighten pages").click();
  await expect(dialog(page)).toBeHidden();
  await expect(page.getByText("The program straightened 2 pages. 1 page was already straight. 1 page has no clear angle. The program did not change these pages.")).toBeVisible();
  await shot(page, "3-done");
  const after = await tilts(page);
  expect(Math.abs(after[0]!)).toBeLessThan(0.1);
  expect(Math.abs(after[1]!)).toBeLessThan(0.1);
  expect(after[2]).toBeNull();
  expect(Math.abs(after[3]!)).toBeLessThan(0.1);

  // A second run finds nothing to do.
  await start(page);
  await button(page, "Measure the tilt").click();
  await expect(dialog(page)).toContainText("No page has a tilt.");
  await expect(button(page, "Straighten pages")).toBeDisabled();
  await button(page, "Cancel").click();

  await undo(page);
  await expect.poll(async () => Math.abs((await tilts(page))[0]! - 3.1)).toBeLessThan(0.15);
  expect(Math.abs((await tilts(page))[3]! + 2.3)).toBeLessThan(0.15);
  expect(errors).toEqual([]);
});

test("the user can type an angle, and an incorrect angle stops the tool", async ({ page }) => {
  const errors = await open(page, textPdf([sheet(4), sheet(2, 0)]), 2);
  await start(page);
  await button(page, "Measure the tilt").click();
  await expect(rows(page)).toHaveCount(2);
  const first = dialog(page).getByLabel("Tilt of page 1 in degrees");
  await first.fill("x");
  await expect(dialog(page)).toContainText("1 angle is incorrect.");
  await expect(rows(page).nth(0)).toContainText("Incorrect angle");
  await expect(button(page, "Straighten pages")).toBeDisabled();
  // One degree of the four: three stay.
  await first.fill("1");
  await dialog(page).getByLabel("Tilt of page 2 in degrees").fill("2.5");
  await expect(dialog(page)).toContainText("2 pages. The program will straighten 2 pages.");
  await button(page, "Straighten pages").click();
  await expect(page.getByText("The program straightened 2 pages.")).toBeVisible();
  expect(Math.abs((await tilts(page))[0]! - 3)).toBeLessThan(0.15);
  expect(errors).toEqual([]);
});

test("the measure can be canceled", async ({ page }) => {
  const errors = await open(page, imagePdf(textPdf([sheet(1.5)]), 150), 150);
  await start(page);
  await button(page, "Measure the tilt").click();
  await button(page, "Cancel").click();
  await expect(button(page, "Measure the tilt")).toBeVisible();
  await expect(rows(page)).toHaveCount(0);
  await button(page, "Cancel").click();
  await expect(dialog(page)).toBeHidden();
  expect(errors).toEqual([]);
});
