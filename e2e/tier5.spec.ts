/// Forms, in a real browser: finding where fields belong on a printed form,
/// making and arranging fields, their properties (format, range, calculation),
/// filling in, and carrying the data out and back in. Works on
/// public/dev/flat-form.pdf and sample.pdf.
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
const first = (page: Page) => page.locator(".viewer .page").first();
async function at(page: Page, fx: number, fy: number): Promise<[number, number]> {
  const box = (await first(page).boundingBox())!;
  return [box.x + box.width * fx, box.y + box.height * fy];
}
const menu = async (page: Page, item: RegExp) => {
  await page.getByRole("toolbar", { name: "Document" }).getByRole("button", { name: "Form", exact: true }).click();
  await page.getByRole("menuitem", { name: item }).click();
};
const showPanel = async (page: Page) => {
  await page.locator(".side-head button").first().click();
  await page.getByRole("menuitem", { name: "Form fields" }).click();
};
/** The boxes of the fields on the pages, while a form tool is in use. */
const boxes = (page: Page) => page.locator(".viewer .field-box");
const box = (page: Page, name: string) => page.locator(`.viewer .field-box[aria-label*=" ${name}"]`);
/** The pointer goes to the layer under the boxes, so they are pressed by place and not as elements. */
async function middle(page: Page, name: string): Promise<[number, number]> {
  const b = (await box(page, name).first().boundingBox())!;
  return [b.x + b.width / 2, b.y + b.height / 2];
}
const dialog = (page: Page) => page.getByRole("dialog");
async function choose(page: Page, label: string, option: string) {
  await dialog(page).getByRole("combobox", { name: label }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}
/** Make a text field at a place and give it a name, with whatever else `setup` does in its properties. */
async function textField(page: Page, fx: number, fy: number, name: string, setup?: () => Promise<void>) {
  const before = await boxes(page).count();
  await page.mouse.click(...(await at(page, fx, fy)));
  await expect(boxes(page)).toHaveCount(before + 1);
  const [x, y] = await at(page, fx, fy);
  await page.mouse.dblclick(x + 20, y + 8);
  await expect(dialog(page)).toBeVisible();
  await dialog(page).getByRole("textbox", { name: "Name" }).fill(name);
  await setup?.();
  await dialog(page).getByRole("button", { name: "Apply" }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(box(page, name)).toHaveCount(1);
}
/** Type into the field at a place, with the Select tool. */
async function fill(page: Page, fx: number, fy: number, value: string) {
  const [x, y] = await at(page, fx, fy);
  await page.mouse.click(x + 20, y + 8);
  await page.keyboard.press("Control+a");
  await page.keyboard.type(value);
  await page.keyboard.press("Tab");
}
/** The values the form holds, as the export dialog lists them. */
async function values(page: Page): Promise<Record<string, string>> {
  await menu(page, /Export form data/);
  await expect(dialog(page)).toContainText("Name");
  const rows = await dialog(page).locator("tbody tr").evaluateAll((trs) => trs.map((tr) => [...tr.querySelectorAll("th, td")].map((c) => c.textContent ?? "")));
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  await expect(dialog(page)).toHaveCount(0);
  return Object.fromEntries(rows.map(([name, value]) => [name, value]));
}

test("finds the fields of a printed form, adds them, and takes them back", async ({ page }) => {
  const errors = await open(page, "flat-form.pdf", 1);
  await menu(page, /Find fields/);
  await expect(dialog(page)).toContainText("7 text fields, 2 check boxes, 2 radio buttons, 1 signature");
  await expect(dialog(page)).toContainText("Date of birth");
  await dialog(page).getByRole("button", { name: "Add 12 fields" }).click();
  await expect(boxes(page)).toHaveCount(12);
  await showPanel(page);
  await expect(page.locator(".side-panel")).toContainText("12 fields");
  await expect(page.locator(".side-panel")).toContainText("Postcode");

  // The new fields can be filled in.
  await tool(page, "Select");
  await page.mouse.click(...(await at(page, 0.4, 0.186)));
  await page.keyboard.type("Ada Lovelace");
  await page.keyboard.press("Tab");
  expect((await values(page))["Full name"]).toBe("Ada Lovelace");

  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.locator(".viewer").hover();
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+z");
  await expect(page.locator(".side-panel")).toContainText("no form fields");
  expect(errors).toEqual([]);
});

test("makes fields, moves, copies, renames and deletes them", async ({ page }) => {
  const errors = await open(page, "sample.pdf", 6);
  await tool(page, "Arrange fields", "Text field");
  await textField(page, 0.2, 0.3, "first");
  // Dragged out, a field takes the size given.
  const [x0, y0] = await at(page, 0.5, 0.3);
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  await page.mouse.move(x0 + 120, y0 + 40, { steps: 5 });
  await page.mouse.up();
  await expect(boxes(page)).toHaveCount(2);
  const drawn = (await boxes(page).nth(1).boundingBox())!;
  expect(Math.abs(drawn.width - 120)).toBeLessThan(6);
  expect(Math.abs(drawn.height - 40)).toBeLessThan(6);

  await tool(page, "Text field", "Check box");
  await page.mouse.click(...(await at(page, 0.2, 0.4)));
  await tool(page, "Check box", "Drop-down list");
  await page.mouse.click(...(await at(page, 0.5, 0.45)));
  await tool(page, "Drop-down list", "Button");
  await page.mouse.click(...(await at(page, 0.2, 0.5)));
  await expect(boxes(page)).toHaveCount(5);

  // Moved by dragging.
  await tool(page, "Button", "Arrange fields");
  const from = await middle(page, "first");
  await page.mouse.move(...from);
  await page.mouse.down();
  await page.mouse.move(from[0] + 30, from[1] + 60, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => Math.round((await middle(page, "first"))[1] - from[1])).toBeGreaterThan(50);

  // Copied with Ctrl+D; the copy is a field of its own.
  await page.keyboard.press("Control+d");
  await expect(boxes(page)).toHaveCount(6);
  await page.keyboard.press("Delete");
  await expect(boxes(page)).toHaveCount(5);

  // Renamed in the panel's list.
  await showPanel(page);
  const row = page.locator(".side-panel").getByText("first", { exact: true });
  await row.click();
  await page.keyboard.press("F2");
  await page.keyboard.press("Control+a");
  await page.keyboard.type("surname");
  await page.keyboard.press("Enter");
  await expect(box(page, "surname")).toHaveCount(1);
  await expect(page.locator(".app:not([data-behind]) .status")).toContainText("unsaved");
  expect(errors).toEqual([]);
});

test("formats, checks and works out values as they are filled in", async ({ page }) => {
  const errors = await open(page, "sample.pdf", 6);
  await tool(page, "Arrange fields", "Text field");
  await textField(page, 0.15, 0.3, "price", async () => {
    await dialog(page).getByRole("tab", { name: "Format" }).click();
    await choose(page, "Category", "Number");
    await dialog(page).getByRole("textbox", { name: "Currency symbol" }).fill("$");
    await expect(dialog(page)).toContainText("$");
  });
  await textField(page, 0.45, 0.3, "qty", async () => {
    await dialog(page).getByRole("tab", { name: "Format" }).click();
    await choose(page, "Category", "Number");
    await choose(page, "Decimal places", "0");
    await dialog(page).getByRole("tab", { name: "Validate" }).click();
    await choose(page, "Validation", "Number in a range");
    await dialog(page).getByRole("textbox", { name: "From" }).fill("0");
    await dialog(page).getByRole("textbox", { name: "To" }).fill("100");
  });
  await textField(page, 0.15, 0.4, "total", async () => {
    await dialog(page).getByRole("tab", { name: "Calculate" }).click();
    await choose(page, "Calculation", "Formula");
    await dialog(page).locator("textarea.fp-code").fill("price * qty * 1.2");
  });
  await showPanel(page);
  await page.locator(".side-panel").getByText("Calculation order").click();
  await expect(page.locator(".side-panel")).toContainText("total");

  await tool(page, "Text field", "Arrange fields");
  await tool(page, "Select");
  await fill(page, 0.15, 0.3, "12.5");
  await fill(page, 0.45, 0.3, "4");
  // Tab has gone on into the total, which shows what was just worked out, not what it held before.
  await expect.poll(() => page.evaluate(() => (document.activeElement as HTMLInputElement | null)?.value)).toBe("60");
  await expect.poll(async () => (await values(page)).total).toBe("60");

  // A quantity out of range is refused, with the reason, and the form stays as it was.
  await fill(page, 0.45, 0.3, "500");
  await expect(page.getByRole("alert").or(page.locator(".astryx-banner")).first()).toContainText("100");
  await expect(page.locator("body")).not.toContainText("INVALID_VALUE");
  expect((await values(page)).qty).toBe("4");
  expect(errors).toEqual([]);
});

test("carries the form's data out to a file and back in", async ({ page }) => {
  const errors = await open(page, "flat-form.pdf", 1);
  await menu(page, /Find fields/);
  await dialog(page).getByRole("button", { name: "Add 12 fields" }).click();
  await expect(boxes(page)).toHaveCount(12);
  await tool(page, "Select");
  await page.mouse.click(...(await at(page, 0.4, 0.186)));
  await page.keyboard.type("Grace Hopper");
  await page.keyboard.press("Tab");
  await expect.poll(async () => (await values(page))["Full name"]).toBe("Grace Hopper");

  await menu(page, /Export form data/);
  await dialog(page).getByText("JSON", { exact: true }).click();
  const [download] = await Promise.all([page.waitForEvent("download"), dialog(page).getByRole("button", { name: "Export" }).click()]);
  expect(download.suggestedFilename()).toBe("flat-form data.json");
  const data = JSON.parse(fs.readFileSync(await download.path(), "utf8"));
  expect(data["Full name"]).toBe("Grace Hopper");

  await menu(page, /Reset form/);
  await expect.poll(async () => (await values(page))["Full name"]).toBe("");

  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), menu(page, /Import form data/)]);
  await chooser.setFiles({ name: "people.csv", mimeType: "text/csv", buffer: Buffer.from('Full name,Address,Shoe size\r\n"Hopper, Grace",1 Navy Yard,7\r\n') });
  await expect(dialog(page)).toContainText("filled 2 fields");
  await expect(dialog(page)).toContainText("Shoe size");
  await page.keyboard.press("Escape");
  const after = await values(page);
  expect(after["Full name"]).toBe("Hopper, Grace");
  expect(after.Address).toBe("1 Navy Yard");
  expect(errors).toEqual([]);
});
