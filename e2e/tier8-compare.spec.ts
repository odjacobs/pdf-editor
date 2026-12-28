/// Comparing two files, in a real browser: choosing the other file, the list
/// of differences, the marks on the pages, the side-by-side view and the
/// report. The two files are made here.
import { expect, test, type Page } from "@playwright/test";
import * as mupdf from "mupdf";

/** A PDF with a page of lines for each list given, and optionally a password. */
function pdf(pages: string[][], password?: string): Buffer {
  const doc = new mupdf.PDFDocument();
  const fonts = doc.newDictionary();
  fonts.put("F1", doc.addSimpleFont(new mupdf.Font("Helvetica")));
  const resources = doc.newDictionary();
  resources.put("Font", fonts);
  for (const lines of pages) {
    const content = lines.map((line, i) => `BT /F1 14 Tf 72 ${700 - i * 24} Td (${line}) Tj ET\n`).join("");
    doc.insertPage(-1, doc.addPage([0, 0, 612, 792], 0, resources, content));
  }
  return Buffer.from(doc.saveToBuffer(password ? `encrypt=aes-256,user-password=${password},owner-password=owner,permissions=-1` : "").asUint8Array());
}

const section = (n: number, day: string) => [`Section ${n}`, `Deliveries for section ${n} arrive on ${day} mornings.`, `Keep the paperwork for shelf ${n * 11} in the office.`];
const OLDER = [section(1, "Monday"), section(2, "Tuesday"), section(3, "Friday")];
const NEWER = [section(1, "Monday"), section(2, "Thursday"), ["A new page", "Forklift keys are signed for at the desk."], section(3, "Friday")];

async function open(page: Page, bytes: Buffer, count = 4) {
  await page.addInitScript(() => {
    for (const name of ["showSaveFilePicker", "showOpenFilePicker", "showDirectoryPicker"]) delete (window as unknown as Record<string, unknown>)[name];
  });
  const errors: string[] = [];
  page.on("console", (msg) => msg.type() === "error" && errors.push(msg.text()));
  page.on("pageerror", (err) => errors.push(String(err)));
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.route((url) => url.pathname === "/dev/newer.pdf", (route) => route.fulfill({ body: bytes, contentType: "application/pdf" }));
  await page.goto("/?open=/dev/newer.pdf");
  await expect(page.locator(".page-nav")).toContainText(`/ ${count}`, { timeout: 45_000 });
  return errors;
}

const tools = async (page: Page, item: RegExp) => {
  await page.getByRole("toolbar", { name: "Document" }).getByRole("button", { name: "Tools", exact: true }).click();
  await page.getByRole("menuitem", { name: item }).click();
};
const dialog = (page: Page) => page.getByRole("dialog");

async function choose(page: Page, bytes: Buffer) {
  await tools(page, /^Compare with another file…/);
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), dialog(page).getByRole("button", { name: "Select file…" }).click()]);
  await chooser.setFiles({ name: "older.pdf", mimeType: "application/pdf", buffer: bytes });
  await dialog(page).getByRole("button", { name: "Compare", exact: true }).click();
}

test("lists the differences, marks them, shows them side by side and writes a report", async ({ page }) => {
  const errors = await open(page, pdf(NEWER));
  await choose(page, pdf(OLDER));

  const panel = page.getByRole("region", { name: "Comparison results" });
  await expect(panel.locator(".compare-summary")).toHaveText("2 differences");
  const replaced = panel.getByRole("button", { name: "“Tuesday” changed to “Thursday”" });
  const added = panel.getByRole("button", { name: /^Page added: A new page/ });
  await expect(replaced).toBeVisible();
  await expect(added).toBeVisible();

  await replaced.click();
  await expect(replaced).toHaveAttribute("aria-current", "true");
  await expect(page.locator('.viewer .compare-mark.selected[data-category="replaced"] polygon')).toHaveCount(1);
  await panel.getByRole("button", { name: "Next difference" }).click();
  await expect(added).toHaveAttribute("aria-current", "true");
  await expect(page.locator(".viewer .compare-whole")).toHaveCount(1);

  await replaced.click();
  await panel.getByRole("button", { name: "Side by side" }).click();
  const sides = dialog(page);
  await expect(sides.getByRole("figure", { name: "Old version" })).toContainText("Old: page 2");
  await expect(sides.getByRole("figure", { name: "New version" })).toContainText("New: page 2");
  await expect(sides.locator(".compare-mark.selected polygon")).toHaveCount(2);
  await expect.poll(() => sides.locator("canvas").first().evaluate((c: HTMLCanvasElement) => c.width)).toBe(918);
  await sides.getByRole("button", { name: "Next" }).click();
  await expect(sides).toContainText("Old: no page");
  await expect(sides).toContainText("New: page 3");
  await sides.getByRole("button", { name: "Close", exact: true }).click();

  // The filter narrows both the list and the marks.
  await panel.getByRole("combobox", { name: "Show" }).click();
  await page.getByRole("option", { name: /^Pages/ }).click();
  await expect(replaced).toHaveCount(0);
  await expect(page.locator('.viewer .compare-mark[data-category="replaced"]')).toHaveCount(0);

  // The report opens in a tab of its own: a summary, the old and new page 2, and the added page.
  await panel.getByRole("button", { name: "Report" }).click();
  await expect(page.getByText("newer (comparison).pdf").first()).toBeVisible();
  await expect(page.locator(".page-nav:visible")).toContainText("/ 4");
  expect(errors).toEqual([]);
});

test("asks for the other file's password, and can be closed", async ({ page }) => {
  const errors = await open(page, pdf(NEWER));
  await choose(page, pdf(NEWER, "secret"));
  await dialog(page).locator('input[type="password"]').fill("secret");
  await dialog(page).getByRole("button", { name: "OK" }).click();
  const panel = page.getByRole("region", { name: "Comparison results" });
  await expect(panel.locator(".compare-summary")).toHaveText("The program found no differences.");
  await panel.getByRole("button", { name: "Close comparison" }).click();
  await expect(panel).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("compares a longer document with the help of the drawing engines", async ({ page }) => {
  const sheets = (day: (n: number) => string) => Array.from({ length: 80 }, (_, n) => section(n + 1, day(n)));
  const problems: string[] = [];
  page.on("console", (msg) => msg.text().includes("could not read the pages") && problems.push(msg.text()));
  const errors = await open(page, pdf(sheets((n) => (n === 62 ? "Thursday" : "Monday"))), 80);
  await choose(page, pdf(sheets(() => "Monday")));

  const panel = page.getByRole("region", { name: "Comparison results" });
  await expect(panel.locator(".compare-summary")).toHaveText("1 difference");
  await panel.getByRole("button", { name: "“Monday” changed to “Thursday”" }).click();
  await expect(page.locator(".compare-mark").first()).toBeVisible();
  expect([...errors, ...problems]).toEqual([]);
});
