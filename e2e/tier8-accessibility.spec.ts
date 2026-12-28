/// Accessibility, in a real browser: checking a document, tagging it, the
/// Tags panel, the reading order over the page, alternate text, and saving.
/// Works on public/dev/tier1.pdf and on a page with a picture made here.
import fs from "node:fs";
import { expect, test, type Page } from "@playwright/test";

async function open(page: Page, name: string, pages: number) {
  await page.addInitScript(() => {
    for (const n of ["showSaveFilePicker", "showOpenFilePicker", "showDirectoryPicker"]) delete (window as unknown as Record<string, unknown>)[n];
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
const tool = async (page: Page, item: RegExp) => {
  await page.getByRole("toolbar", { name: "Document" }).getByRole("button", { name: "Tools", exact: true }).click();
  await page.getByRole("menuitem", { name: item }).click();
};
const dialog = (page: Page) => page.getByRole("dialog");
const rule = (page: Page, id: string) => page.locator(`[data-rule="${id}"]`);

test("checks a document, tags it, fixes what it can and saves", async ({ page }) => {
  const errors = await open(page, "tier1.pdf", 6);

  await tool(page, /^Accessibility check/);
  await expect(rule(page, "tagged")).toContainText("Failed");
  await rule(page, "tagged").getByRole("button", { name: "Tag the document" }).click();
  await dialog(page).getByRole("button", { name: "OK" }).click();
  await expect(dialog(page)).toContainText("7 headings", { timeout: 60_000 });
  await dialog(page).getByRole("button", { name: "OK" }).click();

  // The Tags panel is shown: choosing a tag shows where it is.
  const tree = page.getByRole("tree", { name: "Tags" });
  await expect(tree.getByRole("treeitem", { name: /^Document/ })).toBeVisible();
  await tree.getByRole("button", { name: /H1 Chapter 2: Receiving/ }).click();
  await expect(page.getByTestId("tag-place")).toHaveCount(1);
  await expect(page.locator(".page-nav input")).toHaveValue("2");

  // Its properties can be changed, and it can be moved.
  const editor = page.getByRole("form", { name: "Tag properties" });
  await editor.getByLabel("Title").fill("Second chapter");
  await editor.getByRole("button", { name: "Save tag" }).click();
  await expect(tree.getByRole("button", { name: /H1 Second chapter/ })).toBeVisible();
  await editor.getByRole("button", { name: "Move up" }).click();
  await expect(editor.getByRole("button", { name: "Move down" })).toBeEnabled();

  await tool(page, /^Accessibility check/);
  await expect(rule(page, "tagged")).toContainText("Passed");
  await expect(rule(page, "content")).toContainText("Passed");
  await rule(page, "title").getByRole("button", { name: "Set the title…" }).click();
  await expect(dialog(page).getByLabel("Title", { exact: true })).toHaveValue("Warehouse handbook");
  await dialog(page).getByLabel("Title", { exact: true }).fill("Handbook of the warehouse");
  await dialog(page).getByRole("button", { name: "Apply" }).click();
  await expect(rule(page, "title")).toContainText("Passed");
  await expect(rule(page, "language")).toContainText("Passed");

  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 60_000 }), page.keyboard.press("Control+s")]);
  const mupdf = await import("mupdf");
  const doc = new mupdf.PDFDocument(fs.readFileSync(await download.path()));
  const root = doc.getTrailer().get("Root");
  expect(root.get("StructTreeRoot").isDictionary()).toBe(true);
  expect(root.get("Lang").asString()).toBe("en-US");
  expect(doc.getMetaData("info:Title")).toBe("Handbook of the warehouse");
  expect(errors).toEqual([]);
});

test("shows and changes the reading order", async ({ page }) => {
  const errors = await open(page, "tier1.pdf", 6);
  await tool(page, /Reading order/);
  await dialog(page).getByRole("button", { name: "Tag the document" }).click();
  await dialog(page).getByRole("button", { name: "OK" }).click();
  await dialog(page).getByRole("button", { name: "OK" }).click({ timeout: 60_000 });

  const layer = page.getByRole("group", { name: "Reading order of page 1" });
  await expect(layer.getByRole("button", { name: "Region 1: H1" })).toBeVisible();
  await layer.getByRole("button", { name: "Region 2: P" }).click();
  const bar = page.getByRole("toolbar", { name: "Region" });
  await bar.getByRole("button", { name: "Read earlier" }).click();
  await expect(layer.getByRole("button", { name: "Region 1: P" })).toBeVisible();
  await expect(layer.getByRole("button", { name: "Region 2: H1" })).toBeVisible();
  await bar.getByLabel("Kind of region").selectOption({ label: "Heading 2" });
  await expect(layer.getByRole("button", { name: "Region 1: H2" })).toBeVisible();
  await tool(page, /Reading order/);
  await expect(layer).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("steps through the figures for alternate text", async ({ page }) => {
  const errors = await open(page, "tier1.pdf", 6);
  // A page of its own with a picture, opened in place of the fixture.
  const mupdf = await import("mupdf");
  const doc = new mupdf.PDFDocument();
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 40, 30], false);
  pixmap.clear(100);
  const xobjects = doc.newDictionary();
  xobjects.put("Im", doc.addImage(new mupdf.Image(pixmap.asPNG())));
  const resources = doc.newDictionary();
  resources.put("XObject", xobjects);
  doc.insertPage(-1, doc.addPage([0, 0, 612, 792], 0, resources, "q 240 0 0 180 72 500 cm /Im Do Q"));
  await page.route((url) => url.pathname === "/dev/picture.pdf", (route) => route.fulfill({ body: Buffer.from(doc.saveToBuffer("").asUint8Array()), contentType: "application/pdf" }));
  await page.goto("/?open=/dev/picture.pdf");
  await expect(page.locator(".page-nav")).toContainText("/ 1", { timeout: 45_000 });

  await tool(page, /^Tag the document/);
  await dialog(page).getByRole("button", { name: "OK" }).click();
  await expect(dialog(page)).toContainText("1 figures", { timeout: 60_000 });
  await dialog(page).getByRole("button", { name: "OK" }).click();

  await tool(page, /^Set alternate text/);
  await expect(dialog(page)).toContainText("Figure 1 of 1, on page 1");
  await expect.poll(() => dialog(page).locator("canvas").evaluate((c: HTMLCanvasElement) => c.width)).toBeGreaterThan(100);
  await dialog(page).getByRole("textbox").fill("A grey rectangle");
  await dialog(page).getByRole("button", { name: "Save and close" }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.getByRole("tree", { name: "Tags" }).getByRole("button", { name: "Figure A grey rectangle" })).toBeVisible();
  expect(errors).toEqual([]);
});
