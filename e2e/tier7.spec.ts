/// Creating and converting, in a real browser: exporting to Word, Excel,
/// PowerPoint, pictures and text; a PDF made of pictures; reading the text of
/// a scanned page with Tesseract, with no network; making a file smaller; and
/// saving as PDF/A. Works on public/dev/tier1.pdf, sample.pdf and form.pdf.
import fs from "node:fs";
import { expect, test, type Page } from "@playwright/test";

async function prepare(page: Page) {
  // Without the system's file dialogs to work, the page falls back to a file input and to downloads.
  await page.addInitScript(() => {
    for (const name of ["showSaveFilePicker", "showOpenFilePicker", "showDirectoryPicker"]) delete (window as unknown as Record<string, unknown>)[name];
  });
  const errors: string[] = [];
  page.on("console", (msg) => msg.type() === "error" && errors.push(msg.text()));
  page.on("pageerror", (err) => errors.push(String(err)));
  await page.setViewportSize({ width: 1400, height: 900 });
  return errors;
}
async function open(page: Page, name: string, pages: number) {
  const errors = await prepare(page);
  await page.goto(`/?open=/dev/${name}`);
  await shows(page, pages);
  return errors;
}
async function shows(page: Page, pages: number) {
  await expect(page.locator(".page-nav")).toContainText(`/ ${pages}`, { timeout: 45_000 });
  await expect.poll(() => page.locator(".viewer canvas").first().evaluate((c: HTMLCanvasElement) => c.width), { timeout: 30_000 }).toBeGreaterThan(0);
}
const menu = async (page: Page, item: RegExp) => {
  await page.getByRole("toolbar", { name: "Document" }).getByRole("button", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: item }).click();
};
const dialog = (page: Page) => page.getByRole("dialog");
/** Do what starts a download, and read what was written. */
async function downloaded(page: Page, start: () => Promise<unknown>) {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 60_000 }), start()]);
  return { name: download.suggestedFilename(), bytes: fs.readFileSync(await download.path()) };
}
/** The text of an Office file, read back by another program. */
async function officeText(bytes: Uint8Array, type: string) {
  const mupdf = await import("mupdf");
  const doc = mupdf.Document.openDocument(bytes, type);
  return Array.from({ length: doc.countPages() }, (_, i) => doc.loadPage(i).toStructuredText("").asText()).join("\n");
}
const exportAs = async (page: Page, format: string, before?: () => Promise<unknown>) => {
  await menu(page, /^Export…/);
  await dialog(page).getByRole("radio", { name: new RegExp(`^${format}`) }).check();
  await before?.();
  return downloaded(page, () => dialog(page).getByRole("button", { name: "Export…" }).click());
};

test("exports pages as Word, PowerPoint, text and a picture", async ({ page }) => {
  const errors = await open(page, "tier1.pdf", 6);

  const word = await exportAs(page, "Word document");
  expect(word.name).toBe("tier1.docx");
  const text = await officeText(word.bytes, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  expect(text).toContain("Chapter 1: Introduction");
  expect(text).toContain("Chapter 6");
  await expect(dialog(page)).toHaveCount(0);

  const slides = await exportAs(page, "PowerPoint presentation", () => dialog(page).getByRole("radio", { name: "Current page" }).check());
  expect(slides.name).toBe("tier1.pptx");
  expect(slides.bytes.subarray(0, 2).toString()).toBe("PK");
  expect(slides.bytes.includes(Buffer.from("ppt/slides/slide1.xml"))).toBe(true);
  expect(slides.bytes.includes(Buffer.from("ppt/slides/slide2.xml"))).toBe(false);

  const plain = await exportAs(page, "Plain text", async () => {
    await dialog(page).getByRole("radio", { name: "Range" }).check();
    await dialog(page).getByLabel("Page range").fill("2-3");
  });
  expect(plain.name).toBe("tier1.txt");
  const words = plain.bytes.toString("utf8");
  expect(words).toContain("Chapter 2: Receiving");
  expect(words).toContain("Chapter 3: Storage");
  expect(words).not.toContain("Chapter 1");
  expect(words).toContain("\f");

  const picture = await exportAs(page, "Images", () => dialog(page).getByRole("radio", { name: "Current page" }).check());
  expect(picture.name).toBe("tier1 page 1.png");
  expect([...picture.bytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  // 150 pixels to the inch across a US Letter page.
  expect(picture.bytes.readUInt32BE(16)).toBe(1275);
  expect(errors).toEqual([]);
});

test("says so when there are no tables to make an Excel workbook of", async ({ page }) => {
  await open(page, "sample.pdf", 6);
  await menu(page, /^Export…/);
  await dialog(page).getByRole("radio", { name: /^Excel workbook/ }).check();
  await dialog(page).getByRole("button", { name: "Export…" }).click();
  await expect(page.getByText("The program found no tables on these pages.")).toBeVisible();
  // A sheet for each page always has something to hold.
  await menu(page, /^Export…/);
  await dialog(page).getByRole("radio", { name: /^Excel workbook/ }).check();
  await dialog(page).getByRole("radio", { name: /^A sheet for each page/ }).check();
  const book = await downloaded(page, () => dialog(page).getByRole("button", { name: "Export…" }).click());
  expect(book.name).toBe("sample.xlsx");
  expect(book.bytes.includes(Buffer.from("xl/worksheets/sheet6.xml"))).toBe(true);
});

test("makes a PDF of a picture, reads its text, and makes it smaller", async ({ page }) => {
  test.setTimeout(180_000);
  // A scan: a picture of two lines of text, as a scanner makes at 200 pixels to the inch.
  const mupdf = await import("mupdf");
  const source = new mupdf.PDFDocument();
  const font = source.addSimpleFont(new mupdf.Font("Helvetica"), "Latin");
  const resources = source.newDictionary();
  const fonts = source.newDictionary();
  fonts.put("F1", font);
  resources.put("Font", fonts);
  source.insertPage(-1, source.addPage([0, 0, 612, 792], 0, resources, "BT /F1 16 Tf 72 692 Td (Every pallet is counted twice.) Tj 0 -32 Td (Walk only on the marked paths.) Tj ET"));
  const pixmap = source.loadPage(0).toPixmap(mupdf.Matrix.scale(200 / 72, 200 / 72), mupdf.ColorSpace.DeviceGray, false, true);
  // Below the text, a photograph: shades that run into one another, with grain.
  const [pixels, stride] = [pixmap.getPixels(), pixmap.getStride()];
  for (let y = 1200; y < 2000; y++) for (let x = 200; x < 1500; x++) pixels[y * stride + x] = Math.max(0, Math.min(255, Math.round(((x - 200) / 1300) * 200 + 30 * Math.sin(y / 40) + ((x * 7919 + y * 104729) % 23))));
  pixmap.setResolution(200, 200);
  const scan = Buffer.from(pixmap.asPNG());

  const errors = await prepare(page);
  // Reading must work with no network: only this server may be asked for anything.
  const elsewhere: string[] = [];
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === "localhost" || url.protocol === "blob:" || url.protocol === "data:") return route.continue();
    elsewhere.push(url.href);
    return route.abort();
  });
  await page.goto("/");
  await menu(page, /^Create PDF from images…/);
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), dialog(page).getByRole("button", { name: "Select images…" }).click()]);
  await chooser.setFiles([{ name: "delivery note.png", mimeType: "image/png", buffer: scan }]);
  await expect(dialog(page).getByRole("list", { name: "Images" })).toContainText("delivery note.png");
  await dialog(page).getByRole("button", { name: "Create", exact: true }).click();
  await shows(page, 1);

  // Nothing to find yet: the page is a picture.
  await menu(page, /^Recognize text…/);
  await dialog(page).getByRole("button", { name: "Find pages to read" }).click();
  await expect(dialog(page).locator("p[role=status]")).toContainText("1 page to read.");
  await dialog(page).getByRole("button", { name: "Read 1 page" }).click();
  await expect(dialog(page).locator("p[role=status]")).toContainText(/found 1\d words on 1 page/, { timeout: 120_000 });
  await dialog(page).getByRole("button", { name: "Close" }).click();
  expect(elsewhere).toEqual([]);

  // Read once, the page has text, and is not offered again.
  await menu(page, /^Recognize text…/);
  await dialog(page).getByRole("button", { name: "Find pages to read" }).click();
  await expect(dialog(page).locator("p[role=status]")).toContainText("It is not necessary to read these pages. 1 page already has text");
  await dialog(page).getByRole("button", { name: "Cancel" }).click();

  await page.locator(".viewer").hover();
  const whole = await downloaded(page, () => page.keyboard.press("Control+s"));
  const saved = mupdf.Document.openDocument(whole.bytes, "application/pdf");
  expect(saved.loadPage(0).toStructuredText("").asText().replace(/\s+/g, " ")).toContain("Every pallet is counted twice. Walk only on the marked paths.");

  // Smaller: the picture has 200 pixels to the inch, and 96 are asked for.
  await menu(page, /^Decrease file size…/);
  await expect(dialog(page).getByRole("table")).toContainText("Images");
  await dialog(page).getByRole("combobox", { name: "Images" }).click();
  await page.getByRole("option", { name: /Smallest readable/ }).click();
  await dialog(page).getByRole("button", { name: "Decrease", exact: true }).click();
  await expect(dialog(page).locator("p[role=status]")).toContainText(/The old size was [\d.]+ (KB|MB)\. The decrease is \d+%\. The program decreased the size of 1 image\./, { timeout: 60_000 });
  const smaller = await downloaded(page, () => dialog(page).getByRole("button", { name: "Save as…" }).click());
  expect(smaller.name).toBe("delivery note (smaller).pdf");
  expect(smaller.bytes.length).toBeLessThan(whole.bytes.length);
  const small = mupdf.Document.openDocument(smaller.bytes, "application/pdf");
  // The scan is still there, with the 96 pixels to the inch that were asked for in place of its 200.
  const picture = small.asPDF()!.findPage(0).get("Resources", "XObject").get("Im0");
  expect(picture.isStream()).toBe(true);
  expect(picture.get("Width").asNumber()).toBe(816);
  // The words that were read are still there.
  expect(small.loadPage(0).toStructuredText("").asText()).toContain("marked paths");
  expect(errors).toEqual([]);
});

test("stores a scan of print in black and white, unless told not to", async ({ page }) => {
  test.setTimeout(120_000);
  const mupdf = await import("mupdf");
  // Only the print of a page: black words on white paper, as a JPEG in color, as scanners write it.
  const source = new mupdf.PDFDocument();
  const font = source.addSimpleFont(new mupdf.Font("Helvetica"), "Latin");
  const [resources, fonts] = [source.newDictionary(), source.newDictionary()];
  fonts.put("F1", font);
  resources.put("Font", fonts);
  const words = Array.from({ length: 30 }, (_, i) => `(${i + 1}. Every pallet is counted twice, and the count is signed.) Tj 0 -18 Td`).join(" ");
  source.insertPage(-1, source.addPage([0, 0, 612, 792], 0, resources, `BT /F1 12 Tf 72 692 Td ${words} ET`));
  const pixmap = source.loadPage(0).toPixmap(mupdf.Matrix.scale(200 / 72, 200 / 72), mupdf.ColorSpace.DeviceRGB, false, true);
  pixmap.setResolution(200, 200);
  const errors = await prepare(page);
  await page.goto("/");
  await menu(page, /^Create PDF from images…/);
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), dialog(page).getByRole("button", { name: "Select images…" }).click()]);
  await chooser.setFiles([{ name: "count.jpg", mimeType: "image/jpeg", buffer: Buffer.from(pixmap.asJPEG(90, false)) }]);
  await dialog(page).getByRole("button", { name: "Create", exact: true }).click();
  await shows(page, 1);

  for (const scans of [true, false]) {
    await menu(page, /^Decrease file size…/);
    await expect(dialog(page).getByRole("table")).toContainText("Images");
    const box = dialog(page).getByRole("checkbox", { name: /^Store scanned text in black and white/ });
    await expect(box).toBeChecked();
    if (!scans) await box.uncheck();
    await dialog(page).getByRole("combobox", { name: "Images" }).click();
    await page.getByRole("option", { name: /Smallest readable/ }).click();
    await dialog(page).getByRole("button", { name: "Decrease", exact: true }).click();
    await expect(dialog(page).locator("p[role=status]")).toContainText("The program decreased the size of 1 image.", { timeout: 60_000 });
    const smaller = await downloaded(page, () => dialog(page).getByRole("button", { name: "Save as…" }).click());
    const picture = mupdf.Document.openDocument(smaller.bytes, "application/pdf").asPDF()!.findPage(0).get("Resources", "XObject").get("Im0");
    expect(picture.get("Filter").asName()).toBe(scans ? "JBIG2Decode" : "DCTDecode");
    expect(picture.get("Width").asNumber()).toBe(scans ? 1700 : 816);
    if (await dialog(page).count()) await dialog(page).getByRole("button", { name: "Close" }).click();
  }
  expect(errors).toEqual([]);
});

test("checks a document against PDF/A, says what stands in the way, and saves a copy that meets it", async ({ page }) => {
  const errors = await open(page, "tier1.pdf", 6);
  await menu(page, /^Save as PDF\/A or PDF\/X…/);
  await expect(dialog(page).locator("p[role=status]")).toContainText("This document is not PDF/A-2b now", { timeout: 30_000 });
  const found = dialog(page).getByRole("list", { name: "Findings" });
  await expect(found).toContainText("Fonts are not in the file");
  await expect(found).toContainText("The conversion removes the attachments");
  // What loses something is not done unasked.
  const convert = dialog(page).getByRole("button", { name: "Convert and save as…" });
  await expect(convert).toBeDisabled();
  await dialog(page).getByRole("checkbox", { name: "Convert with these losses" }).check();
  const made = await downloaded(page, () => convert.click());
  expect(made.name).toBe("tier1 (PDF-A-2b).pdf");
  await expect(dialog(page)).toContainText("The open document did not change.");
  await dialog(page).getByRole("button", { name: "OK" }).click();

  const text = made.bytes.toString("latin1");
  expect(text).toContain("<pdfaid:part>2</pdfaid:part><pdfaid:conformance>B</pdfaid:conformance>");
  const mupdf = await import("mupdf");
  const doc = mupdf.Document.openDocument(made.bytes, "application/pdf");
  expect(doc.asPDF()!.getTrailer().get("Root", "OutputIntents", 0, "S").asName()).toBe("GTS_PDFA1");
  expect(doc.countPages()).toBe(6);
  expect(doc.loadPage(0).toStructuredText("").asText()).toContain("Chapter 1: Introduction");
  expect(errors).toEqual([]);
});

test("says when a printing standard cannot be met, and why", async ({ page }) => {
  await open(page, "sample.pdf", 6);
  await menu(page, /^Save as PDF\/A or PDF\/X…/);
  await expect(dialog(page).locator("p[role=status]")).toContainText("PDF/A-2b", { timeout: 30_000 });
  await dialog(page).getByRole("combobox", { name: "Standard" }).click();
  await page.getByRole("option", { name: /^PDF\/X-1a/ }).click();
  await expect(dialog(page).getByRole("combobox", { name: "Print condition" })).toBeVisible();
  // The sample's colors are RGB, which this standard has no place for.
  await expect(dialog(page).locator("p[role=status]")).toContainText("cannot convert this document to PDF/X-1a", { timeout: 30_000 });
  await expect(dialog(page).getByRole("list", { name: "Findings" })).toContainText("not CMYK, gray or spot inks");
  await expect(dialog(page).getByRole("button", { name: "Convert and save as…" })).toBeDisabled();
});
