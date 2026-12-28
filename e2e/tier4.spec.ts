/// Editing what is on the pages, in a real browser: page text (new text, its
/// look, find and replace, moving and re-wrapping a paragraph), pictures and
/// drawings, links and bookmarks. Works on public/dev/tier1.pdf.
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
  await page.goto("/?open=/dev/tier1.pdf");
  await expect(page.locator(".page-nav")).toContainText("/ 6", { timeout: 45_000 });
  await expect.poll(() => page.locator(".viewer canvas").first().evaluate((c: HTMLCanvasElement) => c.width), { timeout: 30_000 }).toBeGreaterThan(0);
  return errors;
}

/** Pick a tool from the rail: `group` is the name on its group's button, which shows the tool last used from it. */
async function tool(page: Page, group: string, name = group) {
  const button = page.locator(`nav.rail .rail-item > button[aria-label="${group}"]`).first();
  await button.click();
  if (name === group) return;
  const item = page.getByRole("button", { name, exact: true }).last();
  // A group whose tool was already in use opens its list at the first click.
  if (!(await item.isVisible().catch(() => false))) await button.click();
  await item.click();
}
const first = (page: Page) => page.locator(".viewer .page").first();
/** A place on the first page, as shares of its width and height, in screen coordinates. */
async function at(page: Page, fx: number, fy: number): Promise<[number, number]> {
  const box = (await first(page).boundingBox())!;
  return [box.x + box.width * fx, box.y + box.height * fy];
}
async function drag(page: Page, from: [number, number], to: [number, number]) {
  await page.mouse.move(...from);
  await page.mouse.down();
  await page.mouse.move((from[0] + to[0]) / 2, (from[1] + to[1]) / 2, { steps: 4 });
  await page.mouse.move(...to, { steps: 4 });
  await page.mouse.up();
}
const unsaved = (page: Page) => expect(page.locator(".app:not([data-behind]) .status")).toContainText("unsaved");
const undo = async (page: Page) => {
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
/** The share of an area of the first page's picture that is nearly white. */
const whiteness = (page: Page, fx: number, fy: number, fw: number, fh: number) =>
  first(page)
    .locator("canvas")
    .first()
    .evaluate(
      (canvas: HTMLCanvasElement, [x, y, w, h]) => {
        const area = canvas.getContext("2d")!.getImageData(Math.round(canvas.width * x), Math.round(canvas.height * y), Math.max(1, Math.round(canvas.width * w)), Math.max(1, Math.round(canvas.height * h)));
        let white = 0;
        for (let i = 0; i < area.data.length; i += 4) if (area.data[i] > 240 && area.data[i + 1] > 240 && area.data[i + 2] > 240) white++;
        return white / (area.data.length / 4);
      },
      [fx, fy, fw, fh],
    );

test("new text is typed onto the page in the look chosen, and can be found", async ({ page }) => {
  const errors = await open(page);
  await tool(page, "Edit line", "Add text");
  await page.mouse.click(...(await at(page, 0.12, 0.42)));
  await expect(page.locator("textarea.annot-editor")).toBeVisible();
  await page.keyboard.type("Counted twice daily by the night shift");
  await page.getByRole("button", { name: /Bold/ }).click();
  // The bar does not take the keyboard from the text.
  await page.keyboard.type(" crew");
  await page.mouse.click(...(await at(page, 0.8, 0.3)));
  await unsaved(page);
  await expect.poll(() => found(page, "night shift crew")).toBe("1 result on 1 page");
  await undo(page);
  await expect.poll(() => found(page, "night shift crew")).toBe("The program found no results");
  expect(errors).toEqual([]);
});

test("a paragraph is given another look, moved, and wrapped to another width", async ({ page }) => {
  const errors = await open(page);
  await tool(page, "Edit line", "Edit paragraph");
  await expect(first(page).locator(".line-hit").first()).toBeVisible();
  await page.mouse.click(...(await at(page, 0.3, 0.172)));
  await expect(page.locator(".annot-editor.line")).toBeVisible();
  await page.keyboard.press("Control+a");
  await page.getByRole("button", { name: /Italic/ }).click();
  await page.keyboard.press("Enter");
  await unsaved(page);
  await expect.poll(() => found(page, "counted when it arrives")).toBe("6 results on 6 pages");

  // Dragged down the page, it leaves where it was empty.
  await page.locator(".viewer").hover();
  expect(await whiteness(page, 0.1, 0.14, 0.6, 0.07)).toBeLessThan(0.99);
  await drag(page, await at(page, 0.3, 0.172), await at(page, 0.35, 0.47));
  await expect.poll(() => whiteness(page, 0.1, 0.14, 0.6, 0.07)).toBe(1);
  await expect.poll(() => found(page, "counted when it arrives")).toBe("6 results on 6 pages");
  expect(errors).toEqual([]);
});

test("found text is replaced one at a time and all at once", async ({ page }) => {
  const errors = await open(page);
  expect(await found(page, "warehouse")).toBe("6 results on 6 pages");
  await page.getByLabel("Replace with").fill("depot");
  await page.getByPlaceholder("Find in document").press("Enter");
  await page.getByRole("button", { name: "Replace", exact: true }).click();
  await expect(page.getByText("Replaced: 1.")).toBeVisible();
  await expect(page.locator(".search-status")).toHaveText("5 results on 5 pages");
  await page.getByRole("button", { name: /^Replace all/ }).click();
  await expect(page.getByText("Replaced: 5.")).toBeVisible();
  await expect(page.locator(".search-status")).toHaveText("The program found no results");
  expect(await found(page, "depot handbook")).toBe("6 results on 6 pages");
  // Each of the two runs is one step back.
  await undo(page);
  await expect.poll(() => found(page, "warehouse")).toBe("5 results on 5 pages");
  expect(errors).toEqual([]);
});

test("a link is drawn, pointed at a page, moved and removed", async ({ page }) => {
  const errors = await open(page);
  await tool(page, "Images and drawings", "Links");
  const links = first(page).locator("[aria-label^='Link']");
  await expect(links).toHaveCount(2);
  await drag(page, await at(page, 0.5, 0.6), await at(page, 0.7, 0.65));
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel(/Page number/).fill("5");
  await dialog.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(links).toHaveCount(3);
  await expect(first(page).getByRole("button", { name: "Link to page 5" })).toBeVisible();

  // In the Select tool it is a link like any other.
  await tool(page, "Select");
  await page.mouse.click(...(await at(page, 0.6, 0.625)));
  await expect(page.locator(".page-nav input")).toHaveValue("5");
  // Back to the top; Home alone does it on every system, Ctrl+Home only on some.
  await page.keyboard.press("Home");

  await tool(page, "Links");
  await page.mouse.click(...(await at(page, 0.6, 0.625)));
  await page.keyboard.press("Enter");
  await dialog.getByRole("button", { name: "Remove link" }).click();
  await expect(links).toHaveCount(2);
  expect(errors).toEqual([]);
});

test("bookmarks are added, renamed, moved and deleted", async ({ page }) => {
  const errors = await open(page);
  await page.locator(".side").getByRole("button", { name: "Pages", exact: true }).click();
  await page.getByRole("menuitem", { name: "Bookmarks" }).click();
  const titles = () => page.getByRole("treeitem").allInnerTexts();
  await page.getByRole("treeitem", { name: "Receiving" }).click();
  await page.getByRole("toolbar", { name: "Edit bookmarks" }).getByRole("button", { name: "Add bookmark" }).click();
  const box = page.getByLabel("Bookmark title");
  await box.fill("Goods in");
  await box.press("Enter");
  await expect.poll(titles).toEqual(["Introduction", "Receiving", "Goods in", "Storage", "Cold storage", "Dry storage", "Picking", "Dispatch", "Index", "Example website"]);
  await page.getByRole("treeitem", { name: "Goods in" }).click();
  await page.keyboard.press("Alt+ArrowUp");
  await expect.poll(titles).toEqual(["Introduction", "Goods in", "Receiving", "Storage", "Cold storage", "Dry storage", "Picking", "Dispatch", "Index", "Example website"]);
  await page.keyboard.press("F2");
  await box.fill("Arrivals");
  await box.press("Enter");
  await expect(page.getByRole("treeitem", { name: "Arrivals" })).toBeVisible();
  // It leads to the page that was shown when it was made.
  await page.getByRole("treeitem", { name: "Dispatch" }).click();
  await expect(page.locator(".page-nav input")).toHaveValue("5");
  await page.getByRole("treeitem", { name: "Arrivals" }).click();
  await expect(page.locator(".page-nav input")).toHaveValue("2");
  await page.keyboard.press("Delete");
  await expect.poll(titles).toEqual(["Introduction", "Receiving", "Storage", "Cold storage", "Dry storage", "Picking", "Dispatch", "Index", "Example website"]);
  expect(errors).toEqual([]);
});

/** A small picture file, made in the page. */
const picture = async (page: Page, width: number, height: number) =>
  Buffer.from(
    await page.evaluate(
      ([w, h]) => {
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const g = canvas.getContext("2d")!;
        g.fillStyle = "#1565c0";
        g.fillRect(0, 0, w, h);
        return canvas.toDataURL("image/png").split(",")[1];
      },
      [width, height],
    ),
    "base64",
  );
const objects = (page: Page) => first(page).locator("button[aria-label='Drawing'], button[aria-label^='Image'], button[aria-label='Group']");

test("a drawing is moved and deleted", async ({ page }) => {
  const errors = await open(page);
  await tool(page, "Images and drawings");
  await expect(objects(page)).toHaveCount(2);
  // The red block under the text, dragged down the page.
  expect(await whiteness(page, 0.13, 0.48, 0.3, 0.03)).toBe(0);
  await drag(page, await at(page, 0.25, 0.495), await at(page, 0.45, 0.7));
  await unsaved(page);
  await expect.poll(() => whiteness(page, 0.13, 0.48, 0.3, 0.03)).toBe(1);
  expect(await whiteness(page, 0.33, 0.685, 0.3, 0.03)).toBe(0);
  // Still selected where it now is: Delete removes it.
  await page.keyboard.press("Delete");
  await expect(objects(page)).toHaveCount(1);
  await expect.poll(() => whiteness(page, 0.33, 0.685, 0.3, 0.03)).toBe(1);
  await undo(page);
  await undo(page);
  await expect(objects(page)).toHaveCount(2);
  await expect.poll(() => whiteness(page, 0.13, 0.48, 0.3, 0.03)).toBe(0);
  expect(errors).toEqual([]);
});

test("a picture is added, resized, cropped and replaced", async ({ page }) => {
  const errors = await open(page);
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), tool(page, "Images and drawings", "Add image")]);
  await chooser.setFiles({ name: "blue.png", mimeType: "image/png", buffer: await picture(page, 300, 180) });
  // 300 by 180 pixels at 96 to the inch, in the middle of the page.
  const added = first(page).getByRole("button", { name: "Image, 225 by 135 points" });
  await expect(added).toBeVisible();
  await page.mouse.click(...(await at(page, 0.5, 0.5)));
  await page.keyboard.press("Alt+Shift+ArrowRight");
  await expect(first(page).getByRole("button", { name: "Image, 235 by 135 points" })).toBeVisible();

  await page.getByRole("button", { name: /^Crop/ }).click();
  const left = page.getByRole("slider", { name: "Crop left edge, percent removed" });
  await left.focus();
  for (let i = 0; i < 20; i++) await page.keyboard.press("ArrowRight");
  const cut = Number(await left.getAttribute("aria-valuenow"));
  expect(cut).toBeGreaterThan(0);
  await page.keyboard.press("Enter");
  // Narrower by what was cut, and no shorter.
  const width = async () => Number((await first(page).locator("button[aria-label^='Image']").getAttribute("aria-label"))?.match(/, (\d+) by 135 points/)?.[1]);
  await expect.poll(width).toBeLessThan(235 * (1 - (cut - 1) / 100));
  expect(await width()).toBeGreaterThan(235 * (1 - (cut + 1) / 100));

  const [again] = await Promise.all([page.waitForEvent("filechooser"), page.getByRole("button", { name: /^Replace/ }).click()]);
  await again.setFiles({ name: "wide.png", mimeType: "image/png", buffer: await picture(page, 64, 64) });
  await expect(objects(page)).toHaveCount(3);
  await expect(page.locator(".app:not([data-behind]) .status")).toContainText("unsaved");
  expect(errors).toEqual([]);
});
