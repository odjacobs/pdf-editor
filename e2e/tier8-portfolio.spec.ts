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
  await chosen(page, () => dialog(page).getByRole("button", { name: "Choose files…" }).click(), [await inner(), file("notes.txt", "Walk the marked paths."), file("data.bin", "12345")]);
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
  await expect(dialog(page)).toContainText("4 files saved");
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

  await tools(page, /^Make this portfolio an ordinary PDF/);
  await expect(front(page).getByText("This document is not a portfolio.")).toBeVisible();
  await front(page).getByRole("button", { name: "Make it a portfolio" }).click();
  await expect(front(page).locator(".portfolio-tile, .portfolio-table tbody tr")).toHaveCount(3);
  expect(errors).toEqual([]);
});
