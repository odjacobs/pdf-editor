/// Batch actions in a real browser: an action of one's own made, run on the
/// open document and undone; and a built-in one run on two files picked
/// through the file input, with the downloads and the log. Works on
/// public/dev/sample.pdf and form.pdf.
import fs from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

async function open(page: Page) {
  // Without the system's file dialogs to work, the page falls back to a file input and to downloads.
  await page.addInitScript(() => {
    for (const name of ["showSaveFilePicker", "showOpenFilePicker", "showDirectoryPicker"]) delete (window as unknown as Record<string, unknown>)[name];
  });
  const errors: string[] = [];
  page.on("console", (msg) => msg.type() === "error" && errors.push(msg.text()));
  page.on("pageerror", (err) => errors.push(String(err)));
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/?open=/dev/sample.pdf");
  await expect(page.locator(".page-nav")).toContainText("/ 6", { timeout: 45_000 });
  return errors;
}

const actions = async (page: Page) => {
  await page.getByRole("toolbar", { name: "Document" }).getByRole("button", { name: "Tools", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Actions…/ }).click();
};
const dialog = (page: Page) => page.getByRole("dialog");
const choose = async (page: Page, label: string, option: RegExp) => {
  await dialog(page).getByRole("combobox", { name: label }).click();
  await page.getByRole("option", { name: option }).click();
};

test("makes an action of two steps, runs it on the open document and undoes it", async ({ page }) => {
  const errors = await open(page);
  await actions(page);
  await dialog(page).getByRole("button", { name: "New action…" }).click();
  await dialog(page).getByLabel("Name", { exact: true }).fill("Turn and trim");
  await choose(page, "Add a step", /Rotate pages/);
  await choose(page, "Add a step", /Delete pages/);
  await expect(dialog(page)).toContainText("Type the pages to delete.");
  await expect(dialog(page).getByRole("button", { name: "Save" })).toBeDisabled();
  await dialog(page).getByRole("textbox", { name: "Pages" }).fill("last");
  await dialog(page).getByRole("button", { name: "Save" }).click();

  const mine = dialog(page).getByRole("listitem", { name: "Turn and trim" });
  await mine.getByRole("button", { name: "Run…" }).click();
  await expect(dialog(page).getByRole("radio", { name: /^The open document/ })).toBeChecked();
  await dialog(page).getByRole("button", { name: "Start" }).click();
  await expect(dialog(page)).toContainText("Run complete: 1 of 1 done.");
  await expect(dialog(page).getByRole("list", { name: "Log" })).toContainText("6 pages rotated");
  await dialog(page).getByRole("button", { name: "Close" }).click();
  await expect(page.locator(".page-nav")).toContainText("/ 5");

  await page.keyboard.press("Control+z");
  await expect(page.locator(".page-nav")).toContainText("/ 6");
  await page.keyboard.press("Control+z");
  await expect.poll(() => page.locator(".viewer canvas").first().evaluate((c: HTMLCanvasElement) => c.height > c.width)).toBe(true);

  // Kept for next time, and given out as a file.
  await page.reload();
  await expect(page.locator(".page-nav")).toContainText("/ 6", { timeout: 45_000 });
  await actions(page);
  const [download] = await Promise.all([page.waitForEvent("download"), dialog(page).getByRole("listitem", { name: "Turn and trim" }).getByRole("button", { name: "Export" }).click()]);
  expect(JSON.parse(fs.readFileSync(await download.path(), "utf8")).actions[0].steps).toHaveLength(2);
  expect(errors).toEqual([]);
});

test("runs a built-in action on two files and saves the results and the log", async ({ page }) => {
  const errors = await open(page);
  await actions(page);
  await dialog(page).getByRole("listitem", { name: "Prepare to send" }).getByRole("button", { name: "Run…" }).click();

  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), dialog(page).getByRole("button", { name: "Add files…" }).click()]);
  await chooser.setFiles(["sample.pdf", "form.pdf"].map((name) => path.join("public", "dev", name)));
  await expect(dialog(page)).toContainText("2 files");
  await expect(dialog(page).getByRole("button", { name: "Start" })).toBeDisabled();
  await dialog(page).getByLabel("Permissions password", { exact: true }).fill("owner-secret");
  await dialog(page).getByLabel("Permissions password, again").fill("owner-secre");
  await expect(dialog(page).getByRole("button", { name: "Start" })).toBeDisabled();
  await dialog(page).getByLabel("Permissions password, again").fill("owner-secret");

  const downloads: { name: string; file: Promise<string> }[] = [];
  page.on("download", (d) => downloads.push({ name: d.suggestedFilename(), file: d.path() }));
  await dialog(page).getByRole("button", { name: "Start" }).click();
  await expect(dialog(page)).toContainText("Run complete: 2 of 2 done.", { timeout: 60_000 });
  await expect.poll(() => downloads.map((d) => d.name)).toEqual(["sample (to send).pdf", "form (to send).pdf"]);

  const mupdf = await import("mupdf");
  for (const download of downloads) {
    const doc = mupdf.Document.openDocument(fs.readFileSync(await download.file), "application/pdf").asPDF()!;
    expect(doc.getTrailer().get("Encrypt").isDictionary()).toBe(true);
    expect(doc.countPages()).toBeGreaterThan(0);
  }

  const [log] = await Promise.all([page.waitForEvent("download"), dialog(page).getByRole("button", { name: "Save log as CSV" }).click()]);
  const csv = fs.readFileSync(await log.path(), "utf8");
  expect(csv).toContain("sample.pdf,Done");
  expect(csv).toContain("form.pdf,Done");
  expect(errors).toEqual([]);
});
