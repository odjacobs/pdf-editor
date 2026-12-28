/// Organizing pages, in a real browser: combining and splitting files, blank
/// pages, cropping, resizing and numbering, and what goes on every page.
/// Works on public/dev/tier1.pdf (6 letter-size pages with bookmarks).
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

const fixture = path.join(import.meta.dirname, "..", "public", "dev", "tier1.pdf");

async function open(page: Page) {
  // Without the system's file dialogs to work, the page falls back to a file input and to downloads.
  await page.addInitScript(() => {
    for (const name of ["showSaveFilePicker", "showOpenFilePicker", "showDirectoryPicker"]) delete (window as unknown as Record<string, unknown>)[name];
  });
  const errors: string[] = [];
  page.on("console", (msg) => msg.type() === "error" && errors.push(msg.text()));
  page.on("pageerror", (err) => errors.push(String(err)));
  await page.goto("/?open=/dev/tier1.pdf");
  await expect(page.locator(".page-nav")).toContainText("/ 6", { timeout: 45_000 });
  await expect.poll(() => page.locator(".viewer canvas").first().evaluate((c: HTMLCanvasElement) => c.width), { timeout: 30_000 }).toBeGreaterThan(0);
  return errors;
}
const pagesMenu = async (page: Page, item: RegExp) => {
  await page.getByRole("toolbar", { name: "Document" }).getByRole("button", { name: "Pages", exact: true }).click();
  await page.getByRole("menuitem", { name: item }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
};
const act = (page: Page, name: string) => page.getByRole("dialog").getByRole("button", { name, exact: true }).click();
const count = (page: Page) => page.locator(".app:not([data-behind]) .page-nav");
const undo = async (page: Page) => {
  // Out of any text box, where Ctrl+Z would be the box's own.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.locator(".viewer").hover();
  await page.keyboard.press("Control+z");
};
/** How many times some text is found in the document, as the search panel reports it. */
async function found(page: Page, text: string) {
  await page.keyboard.press("Control+f");
  const box = page.getByPlaceholder("Find in document");
  await box.fill("");
  await box.fill(text);
  await expect(page.locator(".search-status")).toHaveText(/result|Nothing|No /, { timeout: 15_000 });
  return page.locator(".search-status").innerText();
}
/** Width over height of the first page as shown. */
const shape = async (page: Page) => {
  const box = (await page.locator(".viewer .page").first().boundingBox())!;
  return box.width / box.height;
};

test("blank pages go in and come out again", async ({ page }) => {
  const errors = await open(page);
  await pagesMenu(page, /Insert blank pages/);
  await page.getByRole("dialog").getByLabel("Number of blank pages").fill("3");
  await act(page, "Insert");
  await expect(count(page)).toContainText("/ 9");
  await undo(page);
  await expect(count(page)).toContainText("/ 6");
  expect(errors).toEqual([]);
});

test("a header and footer with page and Bates numbers is put on, changed and taken off", async ({ page }) => {
  const errors = await open(page);
  await pagesMenu(page, /Header and footer/);
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Header right").fill("Checked copy");
  await dialog.getByLabel("Footer center").click();
  await dialog.getByLabel("Footer center").fill("Sheet ");
  await dialog.getByRole("button", { name: "Page of pages" }).click();
  await expect(dialog.getByLabel("Footer center")).toHaveValue("Sheet <<n>> of <<N>>");
  await act(page, "Apply");
  expect(await found(page, "Checked copy")).toBe("6 results on 6 pages");
  expect(await found(page, "Sheet 4 of 6")).toBe("1 result on 1 page");

  // Opened again, the dialog shows what is there, to change.
  await pagesMenu(page, /Header and footer/);
  await expect(dialog.getByLabel("Header right")).toHaveValue("Checked copy");
  await dialog.getByLabel("Footer left").click();
  await dialog.getByRole("button", { name: "Bates number" }).click();
  await dialog.getByLabel("Prefix").fill("ABC");
  await dialog.getByLabel("Start at").fill("123");
  await act(page, "Apply");
  expect(await found(page, "ABC000125")).toBe("1 result on 1 page");
  expect(await found(page, "Checked copy")).toBe("6 results on 6 pages");

  await pagesMenu(page, /Header and footer/);
  await act(page, "Remove header and footer");
  await expect.poll(() => found(page, "Checked copy")).toBe("The program found no results");
  expect(errors).toEqual([]);
});

test("a text watermark goes on the pages chosen", async ({ page }) => {
  const errors = await open(page);
  await pagesMenu(page, /Watermark/);
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox", { name: "Text", exact: true }).fill("SPECIMEN");
  await dialog.getByRole("combobox", { name: "Odd or even pages" }).click();
  await page.getByRole("option", { name: "Odd pages only" }).click();
  await act(page, "Apply");
  expect(await found(page, "SPECIMEN")).toBe("3 results on 3 pages");
  await undo(page);
  await expect.poll(() => found(page, "SPECIMEN")).toBe("The program found no results");
  expect(errors).toEqual([]);
});

test("cropping and resizing change the shape of the pages", async ({ page }) => {
  const errors = await open(page);
  const letter = 612 / 792;
  expect(await shape(page)).toBeCloseTo(letter, 2);
  await pagesMenu(page, /Crop/);
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox", { name: "Units" }).click();
  await page.getByRole("option", { name: /pt|Points/ }).click();
  await dialog.getByRole("textbox", { name: /^Top/ }).fill("196");
  await dialog.getByRole("textbox", { name: /^Bottom/ }).fill("196");
  await act(page, "Crop");
  // 612 wide, 792 less 392 tall.
  await expect.poll(() => shape(page)).toBeCloseTo(612 / 400, 2);
  await undo(page);
  await expect.poll(() => shape(page)).toBeCloseTo(letter, 2);

  await pagesMenu(page, /Change page size/);
  await dialog.getByRole("combobox", { name: "Size", exact: true }).click();
  await page.getByRole("option", { name: /A4/ }).click();
  await act(page, "Resize");
  await expect.poll(() => shape(page)).toBeCloseTo(595 / 842, 2);
  expect(errors).toEqual([]);
});

test("page numbering is set and shown again", async ({ page }) => {
  const errors = await open(page);
  await pagesMenu(page, /Number pages/);
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("1, 2, 3");
  await dialog.getByRole("button", { name: "Add range" }).click();
  await act(page, "Apply");
  await expect(page.locator(".app:not([data-behind]) .status")).toContainText("(unsaved)");
  await pagesMenu(page, /Number pages/);
  await expect(dialog.getByRole("row")).toHaveCount(3);
  expect(errors).toEqual([]);
});

test("another file is combined with this one, with a bookmark for it", async ({ page }) => {
  const errors = await open(page);
  await pagesMenu(page, /Combine files/);
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: "Combine", exact: true })).toBeDisabled();
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), dialog.getByRole("button", { name: "Add files…" }).click()]);
  await chooser.setFiles(fixture);
  await expect(dialog.getByLabel("Files to combine").getByRole("listitem")).toHaveCount(2);
  await dialog.getByLabel("Add bookmarks for each file").check();
  await act(page, "Combine");
  await expect(count(page)).toContainText("/ 12");
  // The added file's bookmarks are there under its name, and go to its pages.
  await page.locator(".app:not([data-behind]) .side-head button").first().click();
  await page.getByRole("menuitem", { name: "Bookmarks" }).click();
  const tree = page.locator(".side-panel");
  await expect(tree.getByText("tier1", { exact: true })).toBeVisible();
  // Its links came with it: the one on its first page goes to its own fourth page, the tenth of the whole.
  await page.locator(".app:not([data-behind]) .page-nav input").fill("7");
  await page.locator(".app:not([data-behind]) .page-nav input").press("Enter");
  await expect(page.locator(".page-link").first()).toBeVisible();
  await page.locator(".page-link").first().click();
  await expect(page.locator(".app:not([data-behind]) .page-nav input")).toHaveValue("10");
  expect(errors).toEqual([]);
});

test("the document is split into files of two pages", async ({ page }) => {
  const errors = await open(page);
  await pagesMenu(page, /Split/);
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Pages in each file").fill("2");
  await expect(dialog.getByLabel("Files to create").locator("tbody tr")).toHaveCount(3);
  const downloads: string[] = [];
  page.on("download", (d) => downloads.push(d.suggestedFilename()));
  await act(page, "Split");
  await expect(page.getByRole("dialog")).toContainText("saved 3 files");
  expect(downloads).toHaveLength(3);
  expect(new Set(downloads).size).toBe(3);
  await page.getByRole("button", { name: "OK" }).click();
  await expect(count(page)).toContainText("/ 6");
  expect(errors).toEqual([]);
});

test("a page is replaced with one from another file", async ({ page }) => {
  const errors = await open(page);
  await page.getByRole("toolbar", { name: "Document" }).getByRole("button", { name: "Pages", exact: true }).click();
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.getByRole("menuitem", { name: /Replace pages/ }).click()]);
  await chooser.setFiles(fixture);
  await expect(page.getByRole("dialog")).toContainText("Replace page 1 with the first 1 page of tier1.pdf?");
  await page.getByRole("button", { name: "Replace", exact: true }).click();
  await expect(page.locator(".app:not([data-behind]) .status")).toContainText("(unsaved)");
  await expect(count(page)).toContainText("/ 6");
  expect(errors).toEqual([]);
});
