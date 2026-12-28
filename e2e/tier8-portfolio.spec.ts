/// Portfolios, in a real browser: making one from picked files, the panel that
/// lists it, changing what is in it, opening and extracting its files, and
/// turning it back into an ordinary PDF.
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
  return errors;
}

const tools = async (page: Page, item: RegExp) => {
  await page.locator(".app:not([data-behind])").getByRole("toolbar", { name: "Document" }).getByRole("button", { name: "Tools", exact: true }).click();
  await page.getByRole("menuitem", { name: item }).click();
};
const front = (page: Page) => page.locator(".app:not([data-behind])");
const dialog = (page: Page) => page.getByRole("dialog");
const rows = (page: Page) => front(page).locator(".portfolio-table tbody tr");
const row = (page: Page, name: string) => rows(page).filter({ hasText: name });
const file = (name: string, text: string) => ({ name, mimeType: "application/octet-stream", buffer: Buffer.from(text) });

async function chosen(page: Page, start: () => Promise<unknown>, files: ReturnType<typeof file>[]) {
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), start()]);
  await chooser.setFiles(files);
}
async function downloaded(page: Page, start: () => Promise<unknown>) {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 60_000 }), start()]);
  return { name: download.suggestedFilename(), bytes: fs.readFileSync(await download.path()) };
}

/** A one-page PDF to put inside. */
async function inner() {
  const mupdf = await import("mupdf");
  const doc = new mupdf.PDFDocument();
  doc.insertPage(-1, doc.addPage([0, 0, 300, 300], 0, doc.newDictionary(), ""));
  return { name: "drawing.pdf", mimeType: "application/pdf", buffer: Buffer.from(doc.saveToBuffer("").asUint8Array()) };
}

test("makes a portfolio, changes it, and takes files out", async ({ page }) => {
  test.setTimeout(120_000);
  const errors = await prepare(page);
  await page.goto("/");

  await tools(page, /^Create a portfolio…/);
  await dialog(page).getByLabel("Title").fill("Site files");
  await chosen(page, () => dialog(page).getByRole("button", { name: "Select files…" }).click(), [await inner(), file("notes.txt", "Walk the marked paths."), file("data.bin", "12345")]);
  await dialog(page).getByRole("button", { name: "Create", exact: true }).click();

  // The panel comes up by itself.
  await expect(rows(page)).toHaveCount(3, { timeout: 45_000 });
  await expect(rows(page).first()).toContainText("data.bin");
  await front(page).getByRole("button", { name: /^Name/ }).click();
  await expect(rows(page).first()).toContainText("notes.txt");

  await front(page).getByRole("button", { name: "New folder…" }).click();
  await dialog(page).getByLabel("Name").fill("Old");
  await dialog(page).getByRole("button", { name: "OK" }).click();
  await expect(row(page, "Old/")).toBeVisible();
  await row(page, "Old/").dblclick();
  await chosen(page, () => front(page).getByRole("button", { name: "Add files…" }).click(), [file("inside.txt", "deep")]);
  await expect(row(page, "inside.txt")).toBeVisible();
  await front(page).getByRole("button", { name: "All files" }).click();

  await row(page, "data.bin").click();
  await front(page).getByRole("button", { name: "Rename…" }).click();
  await dialog(page).getByLabel("Name").fill("numbers.bin");
  await dialog(page).getByRole("button", { name: "OK" }).click();
  await expect(row(page, "numbers.bin")).toBeVisible();

  await front(page).getByRole("button", { name: "Columns…" }).click();
  await dialog(page).getByRole("button", { name: "Add a column" }).click();
  await dialog(page).getByRole("group", { name: "Column 5" }).getByLabel("Column name").fill("Owner");
  // A column just added can be sorted by at once.
  await dialog(page).getByRole("combobox", { name: "Sort by" }).click();
  await page.getByRole("option", { name: "Owner" }).click();
  await dialog(page).getByRole("button", { name: "Apply" }).click();
  await expect(front(page).getByRole("columnheader", { name: "Owner" })).toBeVisible();

  await row(page, "numbers.bin").click();
  await front(page).getByRole("button", { name: "Details…" }).click();
  await dialog(page).getByLabel("Description").fill("Counts");
  await dialog(page).getByLabel("Owner").fill("Stores");
  await dialog(page).getByRole("button", { name: "Apply" }).click();
  await expect(row(page, "numbers.bin")).toContainText("Stores");
  await expect(row(page, "numbers.bin")).toContainText("Counts");

  await row(page, "numbers.bin").click();
  await front(page).getByRole("button", { name: "Move to…" }).click();
  await dialog(page).getByRole("combobox", { name: "Folder" }).click();
  await page.getByRole("option", { name: "Old" }).click();
  await dialog(page).getByRole("button", { name: "Move", exact: true }).click();
  await expect(row(page, "numbers.bin")).toHaveCount(0);

  // Files dropped on the list go into the portfolio, not into tabs of their own.
  const data = await page.evaluateHandle(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["dropped"], "dropped.txt"));
    return transfer;
  });
  await front(page).locator(".portfolio-list").dispatchEvent("drop", { dataTransfer: data });
  await expect(row(page, "dropped.txt")).toBeVisible();
  await row(page, "dropped.txt").click();
  await page.screenshot({ path: "test-results/portfolio-selected.png" });
  await front(page).getByRole("group", { name: "Selected" }).getByRole("button", { name: "Delete" }).click();
  await dialog(page).getByRole("button", { name: "Delete" }).click();
  await expect(row(page, "dropped.txt")).toHaveCount(0);

  // A text file is looked at in a dialog; another kind is saved.
  await row(page, "notes.txt").dblclick();
  await expect(dialog(page)).toContainText("Walk the marked paths.");
  await dialog(page).getByRole("button", { name: "Close" }).last().click();
  await row(page, "Old/").dblclick();
  const bin = await downloaded(page, () => row(page, "numbers.bin").dblclick());
  expect(bin.name).toBe("numbers.bin");
  expect(bin.bytes.toString()).toBe("12345");
  await front(page).getByRole("button", { name: "All files" }).click();

  // Everything, with the folder in the name where no folders can be made.
  const names: string[] = [];
  page.on("download", (d) => names.push(d.suggestedFilename()));
  await front(page).getByRole("button", { name: "Extract all…" }).click();
  await expect(dialog(page)).toContainText("saved 4 files");
  await dialog(page).getByRole("button", { name: "OK" }).click();
  await expect.poll(() => [...names].sort()).toEqual(["Old - inside.txt", "Old - numbers.bin", "drawing.pdf", "notes.txt"]);

  // Saved and read again by another program.
  await front(page).locator(".viewer").hover();
  const saved = await downloaded(page, () => page.keyboard.press("Control+s"));
  const mupdf = await import("mupdf");
  const doc = mupdf.Document.openDocument(saved.bytes, "application/pdf").asPDF()!;
  expect(doc.getTrailer().get("Root", "Collection", "Folders").isDictionary()).toBe(true);
  expect(Object.keys(doc.getEmbeddedFiles()).sort()).toEqual(["<1>inside.txt", "<1>numbers.bin", "drawing.pdf", "notes.txt"]);

  // Tiles, and a member PDF in a tab of its own.
  await front(page).getByRole("button", { name: "Show tiles" }).click();
  await front(page).locator(".portfolio-tile").filter({ hasText: "drawing.pdf" }).dblclick();
  await expect(page.getByRole("tab", { name: "drawing.pdf" })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("tab", { name: "Site files.pdf" }).click();

  await front(page).locator(".portfolio-tile").filter({ hasText: "notes.txt" }).click();
  await front(page).getByRole("group", { name: "Selected" }).getByRole("button", { name: "Delete" }).click();
  await dialog(page).getByRole("button", { name: "Delete" }).click();
  await expect(front(page).locator(".portfolio-tile").filter({ hasText: "notes.txt" })).toHaveCount(0);

  await tools(page, /^Convert this portfolio to an ordinary PDF/);
  await expect(front(page).getByText("This document is not a portfolio.")).toBeVisible();
  await front(page).getByRole("button", { name: "Convert to a portfolio" }).click();
  await expect(front(page).locator(".portfolio-tile, .portfolio-table tbody tr")).toHaveCount(3);
  expect(errors).toEqual([]);
});

const saveHere = async (page: Page) => {
  await front(page).locator(".viewer").hover();
  await page.keyboard.press("Control+s");
};

/** The comments of the file called `name` inside a saved portfolio. */
async function commentsInside(portfolio: Buffer, name: string) {
  const mupdf = await import("mupdf");
  const doc = mupdf.Document.openDocument(portfolio, "application/pdf").asPDF()!;
  const spec = doc.getEmbeddedFiles()[name];
  const inside = new mupdf.PDFDocument(doc.getEmbeddedFileContents(spec)!.asUint8Array().slice());
  return inside.loadPage(0).getAnnotations().map((a) => a.getType());
}

/** Make a portfolio of a drawing and a note, and wait for its panel. */
async function makeTwo(page: Page) {
  await tools(page, /^Create a portfolio…/);
  await dialog(page).getByLabel("Title").fill("Site files");
  await chosen(page, () => dialog(page).getByRole("button", { name: "Select files…" }).click(), [await inner(), file("notes.txt", "Walk the marked paths.")]);
  await dialog(page).getByRole("button", { name: "Create", exact: true }).click();
  await expect(rows(page)).toHaveCount(2, { timeout: 45_000 });
}

/** Open the drawing from the list, and wait for its tab to be the one in front. */
async function openMember(page: Page) {
  await row(page, "drawing.pdf").dblclick();
  await expect(page.getByRole("tab", { name: /drawing\.pdf/ })).toHaveAttribute("aria-selected", "true", { timeout: 45_000 });
}

/** Draw a comment on the page of the tab in front. */
async function comment(page: Page) {
  // A second press of the tool in hand would open its group instead.
  const draw = front(page).locator('nav.rail .rail-item > button[aria-label="Draw"]').first();
  if ((await draw.getAttribute("aria-pressed")) !== "true") await draw.click();
  const sheet = front(page).locator(".viewer .page").first();
  await expect(sheet.locator("canvas").first()).toBeVisible();
  const box = (await sheet.boundingBox())!;
  await page.mouse.move(box.x + 60, box.y + 60);
  await page.mouse.down();
  await page.mouse.move(box.x + 160, box.y + 140, { steps: 4 });
  await page.mouse.up();
  await expect(page.getByRole("tab", { name: /drawing\.pdf/ }).getByLabel("Unsaved changes")).toBeVisible();
}

test("saves a member back into the portfolio", async ({ page }) => {
  test.setTimeout(120_000);
  const errors = await prepare(page);
  await page.goto("/");
  await makeTwo(page);
  const home = page.getByRole("tab", { name: /Site files\.pdf/ });
  await saveHere(page);

  await openMember(page);
  const member = page.getByRole("tab", { name: /drawing\.pdf/ });
  await comment(page);
  await saveHere(page);
  await expect(front(page).getByText(/The program saved drawing\.pdf into Site files\.pdf\. You must still save the portfolio/)).toBeVisible();
  await expect(member.getByLabel("Unsaved changes")).toHaveCount(0);
  await expect(home.getByLabel("Unsaved changes")).toBeVisible();

  // Undone in the portfolio and saved from the member again, it goes back in.
  await home.click();
  await front(page).locator(".viewer").hover();
  await page.keyboard.press("Control+z");
  await member.click();
  await saveHere(page);
  await expect(front(page).getByText(/The program saved drawing\.pdf into Site files\.pdf/)).toBeVisible();

  await home.click();
  const saved = await downloaded(page, () => saveHere(page));
  expect(await commentsInside(saved.bytes, "drawing.pdf")).toEqual(["Ink"]);

  // Reopened, the change is inside the member.
  await page.reload();
  await chosen(page, () => front(page).getByRole("button", { name: /^Open/ }).first().click(), [{ name: "Site files.pdf", mimeType: "application/pdf", buffer: saved.bytes }]);
  await expect(rows(page)).toHaveCount(2, { timeout: 45_000 });
  await openMember(page);
  await front(page).locator(".side-head").getByRole("button").click();
  await page.getByRole("menuitem", { name: "Comments" }).click();
  await expect(front(page).locator(".side-panel")).toContainText(/Drawing|Ink|Freehand/);
  expect(errors).toEqual([]);
});

test("falls back to Save As when the member cannot go back", async ({ page }) => {
  test.setTimeout(120_000);
  const errors = await prepare(page);
  await page.goto("/");
  await makeTwo(page);
  await openMember(page);
  await comment(page);

  // Renamed there meanwhile: it is still found, and goes back under its new name.
  await page.getByRole("tab", { name: /Site files\.pdf/ }).click();
  await row(page, "drawing.pdf").click();
  await front(page).getByRole("button", { name: "Rename…" }).click();
  await dialog(page).getByLabel("Name").fill("plan.pdf");
  await dialog(page).getByRole("button", { name: "OK" }).click();
  await expect(row(page, "plan.pdf")).toBeVisible();
  await page.getByRole("tab", { name: /drawing\.pdf/ }).click();
  await saveHere(page);
  await expect(front(page).getByText(/The program saved plan\.pdf into Site files\.pdf/)).toBeVisible();
  await comment(page);

  // Removed from the portfolio meanwhile.
  await page.getByRole("tab", { name: /Site files\.pdf/ }).click();
  await row(page, "plan.pdf").click();
  await front(page).getByRole("group", { name: "Selected" }).getByRole("button", { name: "Delete" }).click();
  await dialog(page).getByRole("button", { name: "Delete" }).click();
  await expect(row(page, "plan.pdf")).toHaveCount(0);
  await page.getByRole("tab", { name: /drawing\.pdf/ }).click();
  await saveHere(page);
  await expect(dialog(page)).toContainText("drawing.pdf was removed from the portfolio");
  await dialog(page).getByRole("button", { name: "Cancel" }).click();

  // The portfolio's tab closed: Save As, after which it is a file like any other.
  await page.getByRole("button", { name: "Close Site files.pdf" }).click();
  await dialog(page).getByRole("button", { name: "Do not save" }).click();
  await saveHere(page);
  await expect(dialog(page)).toContainText("The portfolio that contained this file is closed.");
  await downloaded(page, () => dialog(page).getByRole("button", { name: "Save As…" }).click());
  await downloaded(page, () => saveHere(page));
  await expect(dialog(page)).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("offers the first document, and opens it by itself when asked to", async ({ page }) => {
  test.setTimeout(120_000);
  const errors = await prepare(page);
  await page.goto("/");
  await makeTwo(page);
  const offer = front(page).getByRole("group", { name: "Opens first" });
  await expect(offer).toHaveCount(0);
  await row(page, "drawing.pdf").click();
  await front(page).getByRole("button", { name: "Show first" }).click();
  await expect(offer).toContainText("drawing.pdf");
  const saved = await downloaded(page, () => saveHere(page));
  const portfolio = [{ name: "Site files.pdf", mimeType: "application/pdf", buffer: saved.bytes }];
  const open = async () => {
    await page.reload();
    await chosen(page, () => front(page).getByRole("button", { name: /^Open/ }).first().click(), portfolio);
  };

  // Off to begin with: offered, not opened.
  await open();
  await expect(offer).toContainText("drawing.pdf", { timeout: 45_000 });
  await expect(page.getByRole("tab", { name: /drawing\.pdf/ })).toHaveCount(0);
  await offer.getByRole("button", { name: "Open" }).click();
  await expect(page.getByRole("tab", { name: /drawing\.pdf/ })).toHaveAttribute("aria-selected", "true");

  await page.getByRole("tab", { name: /Site files\.pdf/ }).click();
  await front(page).getByRole("button", { name: "Options" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Open the first document automatically" }).click();
  await page.keyboard.press("Escape");
  await open();
  await expect(page.getByRole("tab", { name: /drawing\.pdf/ })).toHaveAttribute("aria-selected", "true", { timeout: 45_000 });
  expect(errors).toEqual([]);
});
