/// Protecting a document, in a real browser: passwords, redaction and hidden
/// information. Signing with a certificate needs the desktop app, so here it
/// is only shown to say so. Works on public/dev/tier1.pdf and sample.pdf.
import fs from "node:fs";
import { expect, test, type Page } from "@playwright/test";

async function open(page: Page, name: string, pages: number) {
  // Without the system's file dialogs to work, the page falls back to a file input and to downloads.
  await page.addInitScript(() => {
    for (const name of ["showSaveFilePicker", "showOpenFilePicker", "showDirectoryPicker"]) delete (window as unknown as Record<string, unknown>)[name];
  });
  const errors: string[] = [];
  page.on("console", (msg) => msg.type() === "error" && errors.push(msg.text()));
  page.on("pageerror", (err) => errors.push(String(err)));
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(`/?open=/dev/${name}`);
  await expect(page.locator(".page-nav")).toContainText(`/ ${pages}`, { timeout: 45_000 });
  await expect.poll(() => page.locator(".viewer canvas").first().evaluate((c: HTMLCanvasElement) => c.width), { timeout: 30_000 }).toBeGreaterThan(0);
  return errors;
}

/** Pick a tool from the rail: `group` is the name on its group's button, which shows the tool last used from it. */
async function tool(page: Page, group: string, name = group) {
  const button = page.locator(`nav.rail .rail-item > button[aria-label="${group}"]`).first();
  await button.click();
  if (name === group) return;
  const item = page.getByRole("button", { name, exact: true }).last();
  if (!(await item.isVisible().catch(() => false))) await button.click();
  await item.click();
}
async function at(page: Page, fx: number, fy: number): Promise<[number, number]> {
  const box = (await page.locator(".viewer .page").first().boundingBox())!;
  return [box.x + box.width * fx, box.y + box.height * fy];
}
async function drag(page: Page, from: [number, number], to: [number, number]) {
  await page.mouse.move(...(await at(page, ...from)));
  await page.mouse.down();
  await page.mouse.move(...(await at(page, ...to)), { steps: 5 });
  await page.mouse.up();
}
const menu = async (page: Page, item: RegExp) => {
  await page.getByRole("toolbar", { name: "Document" }).getByRole("button", { name: "Protect", exact: true }).click();
  await page.getByRole("menuitem", { name: item }).click();
};
const dialog = (page: Page) => page.getByRole("dialog");
const marks = (page: Page) => page.locator(".viewer .redact-areas polygon");
/** Save, which in these tests is a download, and open what was written. */
async function saved(page: Page, password?: string) {
  await page.locator(".viewer").hover();
  const [download] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("Control+s")]);
  const bytes = fs.readFileSync(await download.path());
  const mupdf = await import("mupdf");
  const doc = mupdf.Document.openDocument(bytes, "application/pdf");
  const locked = doc.needsPassword();
  if (locked && password !== undefined) doc.authenticatePassword(password);
  const text = locked && password === undefined ? [] : Array.from({ length: doc.countPages() }, (_, i) => doc.loadPage(i).toStructuredText("preserve-whitespace").asText());
  return { bytes, locked, text, doc };
}

test("marks an area, dragged text and found words, and removes what is marked for good", async ({ page }) => {
  const errors = await open(page, "tier1.pdf", 6);
  await tool(page, "Mark text to redact", "Mark area to redact");
  // Over the third line of the page, "Walk only on the marked paths."
  await drag(page, [0.1, 0.172], [0.5, 0.2]);
  await expect(marks(page)).toHaveCount(1);
  await tool(page, "Mark area to redact", "Mark text to redact");
  // Along the first line, "The warehouse handbook, page 1 of 6."
  await drag(page, [0.125, 0.136], [0.4, 0.136]);
  await expect(marks(page)).toHaveCount(2);
  // Nothing is gone yet: marks only say what will be.
  await expect(page.locator(".status, .doc-name").first()).toContainText("unsaved");

  await menu(page, /Find text to redact/);
  await dialog(page).locator("textarea").first().fill("pallet");
  await dialog(page).getByRole("button", { name: /^Search/ }).click();
  await dialog(page).getByRole("button", { name: "Mark 6 for redaction" }).click();
  await expect(dialog(page)).toHaveCount(0);

  await menu(page, /Apply redactions/);
  await expect(dialog(page)).toContainText("8 marks on 6 pages");
  // Hidden information stays unless it is asked to go as well.
  await expect(dialog(page).getByRole("checkbox", { name: /Also remove hidden information/ })).not.toBeChecked();
  await dialog(page).getByRole("button", { name: "Apply redactions" }).click();
  await expect(dialog(page)).toContainText("8 marks applied on 6 pages");
  await dialog(page).getByRole("button", { name: "Close" }).click();
  await expect(marks(page)).toHaveCount(0);

  const { text, bytes } = await saved(page);
  expect(text).toHaveLength(6);
  for (const one of text) expect(one).not.toContain("pallet");
  expect(text[0]).not.toContain("warehouse handbook");
  expect(text[0]).toContain("counted when it arrives");
  expect(text[0]).not.toContain("Walk only");
  // The file was written afresh: one version, and the word in none of it.
  const raw = bytes.toString("latin1");
  expect(raw.match(/%%EOF/g)).toHaveLength(1);
  expect(errors).toEqual([]);
});

test("a redaction mark can be restyled and deleted before it is applied", async ({ page }) => {
  const errors = await open(page, "tier1.pdf", 6);
  await tool(page, "Mark text to redact", "Mark area to redact");
  await drag(page, [0.1, 0.2], [0.5, 0.26]);
  await expect(marks(page)).toHaveCount(1);
  await page.locator(".redact-layer").getByRole("button", { name: /^Look/ }).click();
  await expect(dialog(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await page.mouse.click(...(await at(page, 0.3, 0.23)));
  await page.locator(".redact-layer").getByRole("button", { name: "Delete" }).click();
  await expect(marks(page)).toHaveCount(0);
  await page.keyboard.press("Control+z");
  await expect(marks(page)).toHaveCount(1);
  expect(errors).toEqual([]);
});

test("protects a document with passwords when it is saved", async ({ page }) => {
  const errors = await open(page, "sample.pdf", 6);
  // Made here and used nowhere else.
  const [toOpen, toChange] = [`open-${Date.now()}-A`, `change-${Date.now()}-B`];
  await menu(page, /Protect with a password/);
  await expect(dialog(page)).toContainText("This document is not protected");
  await dialog(page).getByLabel("Require a password to open").check({ force: true });
  await dialog(page).getByLabel("Restrict what readers may do").check({ force: true });
  const boxes = dialog(page).locator("input[type=password]");
  await expect(boxes).toHaveCount(4);
  await boxes.nth(0).fill(toOpen);
  // Apply waits until each password is given twice alike.
  await boxes.nth(1).fill("something else");
  await boxes.nth(2).fill(toChange);
  await boxes.nth(3).fill(toChange);
  await expect(dialog(page).getByRole("button", { name: "Apply", exact: true })).toBeDisabled();
  await boxes.nth(1).fill(toOpen);
  await dialog(page).getByRole("combobox", { name: "Changes allowed" }).first().click();
  await page.getByRole("option", { name: "None", exact: true }).click();
  await dialog(page).getByRole("button", { name: "Apply", exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);

  const { locked, bytes, doc } = await saved(page);
  expect(locked).toBe(true);
  expect(bytes.toString("latin1")).not.toContain("Sample page");
  expect(doc.authenticatePassword("not it")).toBe(0);
  expect(doc.authenticatePassword(toOpen)).toBe(2);
  expect(doc.authenticatePassword(toChange)).toBe(4);

  // The document goes on being edited, with the protection now shown as it is.
  await menu(page, /Protect with a password/);
  await expect(dialog(page)).toContainText("Protected with AES 256-bit");
  await expect(dialog(page).getByRole("button", { name: "Remove protection" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("lists what is hidden in a document and removes the kinds chosen", async ({ page }) => {
  const errors = await open(page, "tier1.pdf", 6);
  await menu(page, /Remove hidden information/);
  await expect(dialog(page)).toContainText("Attached files (1 item)");
  await expect(dialog(page)).toContainText("stock.csv");
  await expect(dialog(page)).toContainText("Bookmarks (9 items)");
  await dialog(page).getByRole("button", { name: "Select none" }).click();
  await dialog(page).getByRole("checkbox", { name: /Attached files/ }).check({ force: true });
  await dialog(page).getByRole("checkbox", { name: /Hidden layers/ }).check({ force: true });
  await dialog(page).getByRole("button", { name: /^Remove/ }).click();
  await expect(dialog(page)).toContainText("Removed:");
  await dialog(page).getByRole("button", { name: "Close" }).click();

  await menu(page, /Remove hidden information/);
  await expect(dialog(page)).toContainText("Bookmarks (9 items)");
  await expect(dialog(page)).not.toContainText("Attached files");
  await expect(dialog(page)).not.toContainText("Hidden layers");
  await page.keyboard.press("Escape");
  const { bytes, text } = await saved(page);
  expect(bytes.toString("latin1")).not.toContain("stock.csv");
  expect(text[0]).toContain("Chapter 1");
  expect(errors).toEqual([]);
});

test("says that signing with a certificate needs the desktop app, and lists no signatures", async ({ page }) => {
  const errors = await open(page, "sample.pdf", 6);
  await menu(page, /Sign without a visible signature/);
  await expect(dialog(page)).toContainText("needs the desktop app");
  await dialog(page).getByRole("button", { name: "Close" }).click();
  await menu(page, /Show signatures/);
  await expect(page.locator(".side-panel")).toContainText("This document has no signatures");
  // The place for a signature can still be dragged out; the same message follows.
  await menu(page, /Sign with a certificate/);
  await drag(page, [0.5, 0.3], [0.9, 0.4]);
  await expect(dialog(page)).toContainText("needs the desktop app");
  expect(errors).toEqual([]);
});
