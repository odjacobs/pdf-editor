/// Putting pages in order by page number, in a real browser: from the pages'
/// own text, from images of pages (character recognition), and with the
/// questions the program asks about pages it cannot place.
import fs from "node:fs";
import * as mupdf from "mupdf";
import { expect, test, type Page } from "@playwright/test";

const SHOTS = "bench/.out/collate";

/** A page of body text with a number at the bottom; null for no number. */
function textPdf(sheets: { body: number; number: string | null }[]): Buffer {
  const doc = new mupdf.PDFDocument();
  const fonts = doc.newDictionary();
  fonts.put("F1", doc.addSimpleFont(new mupdf.Font("Helvetica")));
  for (const { body, number } of sheets) {
    const resources = doc.newDictionary();
    resources.put("Font", fonts);
    let content = `BT /F1 28 Tf 72 700 Td (Body ${body}) Tj ET BT /F1 14 Tf 72 660 Td (Some words of the page) Tj ET`;
    if (number !== null) content += ` BT /F1 14 Tf 296 36 Td (${number}) Tj ET`;
    doc.insertPage(-1, doc.addPage([0, 0, 612, 792], 0, resources, content));
  }
  return Buffer.from(doc.saveToBuffer("").asUint8Array());
}

/** The same pages as images only, as a scanner gives them. */
function imagePdf(source: Buffer): Buffer {
  const from = mupdf.Document.openDocument(source, "application/pdf");
  const doc = new mupdf.PDFDocument();
  for (let i = 0; i < from.countPages(); i++) {
    const pixmap = from.loadPage(i).toPixmap(mupdf.Matrix.scale(200 / 72, 200 / 72), mupdf.ColorSpace.DeviceGray, false, false);
    const resources = doc.newDictionary();
    const images = doc.newDictionary();
    images.put("Im", doc.addImage(new mupdf.Image(pixmap)));
    resources.put("XObject", images);
    doc.insertPage(-1, doc.addPage([0, 0, 612, 792], 0, resources, "q 612 0 0 792 0 0 cm /Im Do Q"));
  }
  return Buffer.from(doc.saveToBuffer("compress").asUint8Array());
}

const shuffled = (...numbers: number[]) => numbers.map((n) => ({ body: n, number: String(n) }));

async function open(page: Page, bytes: Buffer, pages: number) {
  await page.addInitScript(() => {
    for (const name of ["showSaveFilePicker", "showOpenFilePicker", "showDirectoryPicker"]) delete (window as unknown as Record<string, unknown>)[name];
  });
  const errors: string[] = [];
  page.on("console", (msg) => msg.type() === "error" && errors.push(msg.text()));
  page.on("pageerror", (err) => errors.push(String(err)));
  await page.route((url) => url.pathname === "/dev/collate.pdf", (route) => route.fulfill({ body: bytes, contentType: "application/pdf" }));
  await page.goto("/?open=/dev/collate.pdf");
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
  await page.getByRole("menuitem", { name: /Collate pages/ }).click();
  await expect(dialog(page).locator("canvas").first()).toBeVisible();
}

/** The body numbers of the pages as they are now, from a saved copy. */
async function bodies(page: Page): Promise<number[]> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const [download] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("Control+s")]);
  const doc = mupdf.Document.openDocument(fs.readFileSync(await download.path()), "application/pdf");
  return Array.from({ length: doc.countPages() }, (_, i) => {
    const text = doc.loadPage(i).toStructuredText("").asText();
    return Number(/Body (\d+)/.exec(text)?.[1] ?? NaN);
  });
}

/** Whether an element has drawn something, then a screenshot. */
async function shot(page: Page, name: string) {
  await page.waitForTimeout(700);
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

const undo = async (page: Page) => {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.locator(".viewer").hover();
  await page.keyboard.press("Control+z");
};

test("pages with text numbers are put in order, and undo restores them", async ({ page }) => {
  const errors = await open(page, textPdf(shuffled(3, 1, 6, 2, 5, 4)), 6);
  await start(page);
  await expect(dialog(page)).toContainText("Page 1 of 6");
  await shot(page, "1-mark");
  await button(page, "Read page numbers").click();
  await expect(rows(page)).toHaveCount(6);
  expect(await typed(page)).toEqual(["3", "1", "6", "2", "5", "4"]);
  await expect(dialog(page)).toContainText("6 pages.");
  await shot(page, "3-review");
  await button(page, "Sort pages").click();
  await expect(dialog(page)).toBeHidden();
  await expect(page.getByText("The program sorted 6 pages.")).toBeVisible();
  await undo(page);
  expect(await bodies(page)).toEqual([3, 1, 6, 2, 5, 4]);

  await start(page);
  await button(page, "Read page numbers").click();
  await button(page, "Sort pages").click();
  await expect(dialog(page)).toBeHidden();
  expect(await bodies(page)).toEqual([1, 2, 3, 4, 5, 6]);

  await start(page);
  await button(page, "Read page numbers").click();
  await button(page, "Sort pages").click();
  await expect(dialog(page)).toContainText("The pages are already in order.");
  expect(errors).toEqual([]);
});

test("numbers in images of pages are read by character recognition", async ({ page }) => {
  test.setTimeout(150_000);
  const errors = await open(page, imagePdf(textPdf(shuffled(4, 11, 1, 6, 2, 3))), 6);
  await start(page);
  const began = Date.now();
  await button(page, "Read page numbers").click();
  await expect(rows(page)).toHaveCount(6, { timeout: 90_000 });
  console.log(`Read 6 images of pages in ${Date.now() - began} ms`);
  expect(await typed(page)).toEqual(["4", "11", "1", "6", "2", "3"]);
  await expect(dialog(page)).toContainText("Missing numbers: 5, 7–10.");
  await shot(page, "3-review-images");
  await button(page, "Sort pages").click();
  await expect(page.getByText("The program sorted 6 pages.")).toBeVisible();
  // The saved pages are images: read them again to see their order.
  await start(page);
  await button(page, "Read page numbers").click();
  await expect(rows(page)).toHaveCount(6, { timeout: 90_000 });
  expect(await typed(page)).toEqual(["1", "2", "3", "4", "6", "11"]);
  expect(errors).toEqual([]);
});

test("a correction typed in a row changes the result", async ({ page }) => {
  const errors = await open(page, textPdf(shuffled(2, 3, 1)), 3);
  await start(page);
  await button(page, "Read page numbers").click();
  await dialog(page).getByLabel("Page number at position 1").fill("9");
  await expect(dialog(page)).toContainText("Missing numbers: 2, 4–8.");
  await button(page, "Sort pages").click();
  await expect(page.getByText("The program sorted 3 pages. You gave the number for 1 page.")).toBeVisible();
  expect(await bodies(page)).toEqual([1, 3, 2]);
  expect(errors).toEqual([]);
});

test("the program asks about a page with no number, and about a duplicate", async ({ page }) => {
  const errors = await open(
    page,
    textPdf([{ body: 4, number: "4" }, { body: 2, number: null }, { body: 3, number: "3" }, { body: 1, number: "1" }, { body: 5, number: "3" }]),
    5,
  );
  await start(page);
  await button(page, "Read page numbers").click();
  await expect(dialog(page)).toContainText("Page at position 2. The program found no page number.");
  await expect(dialog(page)).toContainText("1 of 3");
  await shot(page, "2-identify");

  // Skipped, the page stays unresolved and the order cannot be made.
  await button(page, "Skip").click();
  await expect(dialog(page)).toContainText("Positions 3 and 5 both read as 3. This is the page at position 3.");
  await shot(page, "2-identify-duplicate");
  await button(page, "Use this number").click();
  await expect(dialog(page)).toContainText("This is the page at position 5.");
  await dialog(page).getByLabel("Page number", { exact: true }).fill("5");
  await dialog(page).getByLabel("Page number", { exact: true }).press("Enter");
  await expect(dialog(page)).toContainText("1 page needs an answer.");
  await expect(button(page, "Sort pages")).toBeDisabled();
  await shot(page, "3-review-open");

  await dialog(page).getByRole("button", { name: "Position 2 needs an answer" }).click();
  await dialog(page).getByLabel("Page number", { exact: true }).fill("2");
  await button(page, "Use this number").click();
  await button(page, "Sort pages").click();
  await expect(page.getByText("The program sorted 5 pages. You gave the number for 3 pages.")).toBeVisible();
  expect(await bodies(page)).toEqual([1, 2, 3, 4, 5]);
  expect(errors).toEqual([]);
});

test("a page said to have no number stays behind the page before it, or moves to the end", async ({ page }) => {
  const sheets = [{ body: 2, number: "2" }, { body: 9, number: null }, { body: 1, number: "1" }];
  const errors = await open(page, textPdf(sheets), 3);
  for (const [choice, order] of [["Keep after the page before them", [1, 2, 9]], ["Move to the end", [1, 2, 9]]] as const) {
    await start(page);
    await button(page, "Read page numbers").click();
    await button(page, "This page has no number").click();
    await expect(dialog(page)).toContainText("1 page has no number.");
    await dialog(page).getByRole("radio", { name: choice }).check();
    await shot(page, "3-review-no-number");
    await button(page, "Sort pages").click();
    await expect(page.getByText("The program sorted 3 pages. 1 page has no number.")).toBeVisible();
    expect(await bodies(page)).toEqual(order);
    await undo(page);
    await expect.poll(() => bodies(page)).toEqual([2, 9, 1]);
  }
  expect(errors).toEqual([]);
});

test("reading can be canceled", async ({ page }) => {
  const errors = await open(page, imagePdf(textPdf(shuffled(2, 1, 3, 4, 5, 6))), 6);
  await start(page);
  await button(page, "Read page numbers").click();
  await button(page, "Cancel").click();
  await expect(button(page, "Read page numbers")).toBeVisible();
  await button(page, "Cancel").click();
  await expect(dialog(page)).toBeHidden();
  expect(errors).toEqual([]);
});

test("a page can be made larger, and the larger page shows the page number area", async ({ page }) => {
  const sheets = [{ body: 2, number: "2" }, { body: 9, number: null }, { body: 1, number: "1" }];
  const errors = await open(page, textPdf(sheets), 3);
  await start(page);
  const view = dialog(page).locator(".collate-zoom-view");
  const size = () => view.evaluate((el) => ({ box: el.clientWidth, page: el.scrollWidth, top: el.scrollTop, most: el.scrollHeight - el.clientHeight }));
  expect((await size()).page).toBeLessThanOrEqual((await size()).box + 1);
  await button(page, "Zoom in").click();
  await button(page, "Zoom in").click();
  await expect(dialog(page).locator(".collate-zoom")).toContainText("200%");
  const large = await size();
  expect(large.page).toBeGreaterThan(large.box * 1.9);
  // The area is at the bottom of the page, so the box shows the bottom.
  expect(large.top).toBeGreaterThan(large.most * 0.95);
  await shot(page, "5-zoom-mark");
  // The same size stays for the page that the program asks about.
  await button(page, "Read page numbers").click();
  await expect(dialog(page)).toContainText("The program found no page number.");
  await expect(dialog(page).locator(".collate-zoom")).toContainText("200%");
  expect((await size()).top).toBeGreaterThan((await size()).most * 0.8);
  await button(page, "Zoom out").click();
  await button(page, "Zoom out").click();
  await expect(button(page, "Zoom out")).toBeDisabled();
  expect(errors).toEqual([]);
});
