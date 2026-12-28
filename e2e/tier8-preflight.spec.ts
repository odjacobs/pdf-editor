/// Preflight in a real browser: analyzing with a built-in profile, going from a
/// finding to its place, fix-ups and undo, the report, and a profile of one's
/// own exported, deleted and imported. Works on public/dev/tier1.pdf.
import fs from "node:fs";
import { expect, test, type Page } from "@playwright/test";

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
const preflight = async (page: Page) => {
  await page.getByRole("toolbar", { name: "Document" }).getByRole("button", { name: "Tools", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Preflight…/ }).click();
};
const dialog = (page: Page) => page.getByRole("dialog");
const panel = (page: Page) => page.locator(".preflight-panel");
async function downloaded(page: Page, start: () => Promise<unknown>) {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 60_000 }), start()]);
  return { name: download.suggestedFilename(), bytes: fs.readFileSync(await download.path()) };
}

test("analyzes, goes to a finding, fixes, undoes and saves a report", async ({ page }) => {
  const errors = await open(page);
  await preflight(page);
  await dialog(page).getByRole("button", { name: "Analyze", exact: true }).click();
  await expect(panel(page)).toContainText("Sheetfed offset (CMYK)", { timeout: 30_000 });
  await expect(dialog(page)).toHaveCount(0);
  const errorsFound = panel(page).getByRole("region", { name: "Errors" });
  await expect(errorsFound).toContainText("Fonts that are not embedded");

  // A finding leads to its page, and the place is marked there.
  await errorsFound.getByText("Fonts that are not embedded").click();
  await errorsFound.getByRole("button", { name: /^Page 3:/ }).click();
  await expect(page.locator(".preflight-mark rect")).toHaveCount(1);
  await expect(page.getByRole("textbox", { name: /page/i }).first()).toHaveValue("3");

  // The mark turns with the view: round a wide box, it becomes a tall one.
  await errorsFound.getByText("RGB color: drawings").click();
  await errorsFound.getByRole("button", { name: /^Page 1: Drawing/ }).first().click();
  const shape = async () => {
    const box = await page.locator(".preflight-mark rect").boundingBox();
    return box!.width > box!.height ? "wide" : "tall";
  };
  await expect.poll(shape).toBe("wide");
  await page.keyboard.press("Control+Shift+Equal");
  await expect.poll(shape).toBe("tall");
  await page.keyboard.press("Control+Shift+Minus");

  await panel(page).getByRole("button", { name: "Embed missing fonts" }).click();
  await expect(panel(page).getByRole("status", { name: "Correction results" })).toContainText("complete", { timeout: 30_000 });
  await expect(panel(page)).not.toContainText("Fonts that are not embedded");
  await expect(panel(page)).not.toContainText("changed after this analysis");

  await page.keyboard.press("Control+z");
  await expect(panel(page)).toContainText("The document changed after this analysis.");
  await panel(page).getByRole("button", { name: "Analyze again" }).click();
  await expect(panel(page)).toContainText("Fonts that are not embedded", { timeout: 30_000 });

  const pdf = await downloaded(page, () => panel(page).getByRole("button", { name: "Save report as PDF" }).click());
  expect(pdf.name).toBe("tier1 preflight.pdf");
  expect(pdf.bytes.subarray(0, 5).toString()).toBe("%PDF-");
  const text = await downloaded(page, () => panel(page).getByRole("button", { name: "Save report as text" }).click());
  expect(text.bytes.toString()).toContain("Profile: Sheetfed offset (CMYK)");
  expect(errors).toEqual([]);
});

test("makes a profile of one's own, exports it, and analyzes and fixes with it", async ({ page }) => {
  const errors = await open(page);
  await preflight(page);
  await dialog(page).getByRole("button", { name: "New profile" }).click();
  await dialog(page).getByLabel("Name").fill("Fonts only");
  await dialog(page).getByRole("checkbox", { name: "Fonts that are not embedded" }).check();
  await dialog(page).getByRole("button", { name: "Save profile" }).click();

  const file = await downloaded(page, () => dialog(page).getByRole("button", { name: "Export profile" }).click());
  expect(JSON.parse(file.bytes.toString())).toMatchObject({ name: "Fonts only", checks: { "font-not-embedded": { severity: "warning" } } });
  await dialog(page).getByRole("button", { name: "Delete profile" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click();
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), dialog(page).getByRole("button", { name: "Import profile" }).click()]);
  await chooser.setFiles({ name: "fonts.json", mimeType: "application/json", buffer: file.bytes });
  await expect(dialog(page)).toContainText("Fonts only (your profile)");

  await dialog(page).getByRole("button", { name: "Analyze and correct" }).click();
  await expect(panel(page).getByRole("status", { name: "Correction results" })).toContainText("Embed missing fonts: complete.", { timeout: 30_000 });
  await expect(panel(page)).toContainText("The program found no problems.");
  expect(errors).toEqual([]);
});
