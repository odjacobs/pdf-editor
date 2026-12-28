/// Viewing and finding your way around a document, in a real browser. The
/// file opened, public/dev/tier1.pdf, is made by scripts/make-tier1-fixture.mjs
/// and has bookmarks, links, an attachment, two layers and text to search.
import fs from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

const corpus = (name: string) => path.join(import.meta.dirname, "..", "bench", "corpus", name);

async function open(page: Page, url = "/dev/tier1.pdf", pages = 6) {
  const errors: string[] = [];
  page.on("console", (msg) => msg.type() === "error" && errors.push(msg.text()));
  page.on("pageerror", (err) => errors.push(String(err)));
  await page.goto("/?open=" + url);
  await expect(page.locator(".page-nav")).toContainText("/ " + pages, { timeout: 45_000 });
  await expect.poll(() => page.locator(".viewer canvas").first().evaluate((c: HTMLCanvasElement) => c.width), { timeout: 30_000 }).toBeGreaterThan(0);
  return errors;
}

/** Show one of the panels beside the pages. */
async function panel(page: Page, name: string) {
  await page.locator(".app:not([data-behind]) .side-head button").first().click();
  await page.getByRole("menuitem", { name }).click();
}
const view = async (page: Page, item: RegExp) => {
  await page.getByRole("button", { name: "View" }).click();
  await page.getByRole("menuitem", { name: item }).click();
};
const pageNumber = (page: Page) => page.locator(".app:not([data-behind]) .page-nav input");
const goTo = async (page: Page, n: number) => {
  await pageNumber(page).fill(String(n));
  await pageNumber(page).press("Enter");
  await pageNumber(page).blur();
};
/** How much of the first page's picture is the given color, roughly. */
const colored = (page: Page, test: "red" | "green") =>
  page.locator(".viewer .page canvas").first().evaluate((c: HTMLCanvasElement, which) => {
    const data = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < data.length; i += 4) {
      const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
      if (which === "red" ? r > 200 && g < 60 && b < 60 : g > 100 && r < 60 && b < 60) n++;
    }
    return n;
  }, test);

test("bookmarks list the chapters and go to them", async ({ page }) => {
  const errors = await open(page);
  await panel(page, "Bookmarks");
  const tree = page.locator(".side-panel");
  await expect(tree.getByText("Cold storage", { exact: true })).toBeVisible();
  await tree.getByText("Picking", { exact: true }).click();
  await expect(pageNumber(page)).toHaveValue("4");
  await tree.getByText("Dry storage", { exact: true }).click();
  await expect(pageNumber(page)).toHaveValue("3");
  // A bookmark to a web address asks before it opens anything.
  await tree.getByText("Example website", { exact: true }).click();
  await expect(page.getByText("Open this link?")).toBeVisible();
  await expect(page.getByText("https://example.com/")).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(errors).toEqual([]);
});

test("search finds text, marks it on the page and steps through the results", async ({ page }) => {
  const errors = await open(page);
  await page.keyboard.press("Control+f");
  const box = page.getByPlaceholder("Find in document");
  await expect(box).toBeFocused();
  await box.fill("zebra crossing");
  await expect(page.locator(".search-status")).toHaveText("1 result on 1 page");
  await box.press("Enter");
  await expect(pageNumber(page)).toHaveValue("4");
  await expect(page.locator(".search-highlights polygon").first()).toBeVisible();
  // The mark sits on the words: on the fourth line of text, left of the middle of the page.
  const mark = (await page.locator(".search-highlights polygon").first().boundingBox())!;
  const sheet = (await page.locator(".viewer .page", { has: page.locator(".search-highlights polygon") }).first().boundingBox())!;
  expect((mark.y - sheet.y) / sheet.height).toBeGreaterThan(0.17);
  expect((mark.y - sheet.y) / sheet.height).toBeLessThan(0.21);
  expect((mark.x - sheet.x) / sheet.width).toBeLessThan(0.5);

  await box.fill("pallet");
  await expect(page.locator(".search-status")).toHaveText("6 results on 6 pages");
  await box.press("Enter");
  await box.press("Enter");
  await expect(page.locator(".search-hit.search-active")).toHaveCount(1);
  const at = Number(await pageNumber(page).inputValue());
  await page.keyboard.press("F3");
  await expect(pageNumber(page)).toHaveValue(String((at % 6) + 1));
  await page.keyboard.press("Shift+F3");
  await expect(pageNumber(page)).toHaveValue(String(at));

  await box.fill("PALLET");
  await page.getByRole("button", { name: "Match case" }).click();
  await expect(page.locator(".search-status")).toHaveText("The program found no results");
  expect(errors).toEqual([]);
});

test("search covers a 5,000-page document in a few seconds", async ({ page }) => {
  test.skip(!fs.existsSync(corpus("text-5000.pdf")), "benchmark files not generated");
  const errors = await open(page, "/bench/corpus/text-5000.pdf", 5000);
  await page.keyboard.press("Control+f");
  const started = Date.now();
  await page.getByPlaceholder("Find in document").fill("inventory throughput");
  await expect(page.locator(".search-status")).toHaveText(/^[\d,]+ results on [\d,]+ pages$/, { timeout: 30_000 });
  const took = Date.now() - started;
  console.log(`whole-document search of 5,000 pages: ${took} ms, ${await page.locator(".search-status").textContent()}`);
  expect(took).toBeLessThan(10_000);
  // The list holds only the rows near its scroll position.
  expect(await page.locator(".search-hit").count()).toBeLessThan(200);
  expect(errors).toEqual([]);
});

test("an attachment is listed and can be saved", async ({ page }) => {
  // Without a save dialog to work, the browser's download is used.
  await page.addInitScript(() => delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker);
  const errors = await open(page);
  await panel(page, "Attachments");
  await expect(page.locator(".side-panel")).toContainText("stock.csv");
  const [download] = await Promise.all([page.waitForEvent("download"), page.locator(".side-panel").getByRole("button", { name: /Save/ }).click()]);
  expect(download.suggestedFilename()).toBe("stock.csv");
  expect(fs.readFileSync(await download.path(), "utf8")).toBe("pallet,count\nA1,40\nB7,12\n");
  expect(errors).toEqual([]);
});

test("layers show and hide, and stay as set through an edit", async ({ page }) => {
  const errors = await open(page);
  await panel(page, "Layers");
  expect(await colored(page, "red")).toBeGreaterThan(1000);
  expect(await colored(page, "green")).toBe(0);
  await page.getByLabel("Grid").click();
  await expect.poll(() => colored(page, "green")).toBeGreaterThan(1000);
  await page.getByLabel("Notes").click();
  await expect.poll(() => colored(page, "red")).toBe(0);
  // Showing and hiding layers is not a change to the document.
  await expect(page.locator(".status")).toHaveText("tier1.pdf");
  // An edit loads the document afresh; the layers stay as they were set.
  await page.locator('nav.rail .rail-item > button[aria-label="Draw"]').first().click();
  const sheet = (await page.locator(".viewer .page").first().boundingBox())!;
  await page.mouse.move(sheet.x + 400, sheet.y + 200);
  await page.mouse.down();
  await page.mouse.move(sheet.x + 500, sheet.y + 260, { steps: 5 });
  await page.mouse.up();
  await expect(page.locator(".status")).toContainText("(unsaved)");
  await page.waitForTimeout(500);
  expect(await colored(page, "green")).toBeGreaterThan(1000);
  expect(errors).toEqual([]);
});

test("document properties are shown", async ({ page }) => {
  await open(page);
  await page.keyboard.press("Control+d");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Warehouse handbook");
  await expect(dialog).toContainText("Test Author");
  await expect(dialog).toContainText("8.50 × 11.00 in");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("links go to their page, and a web link asks first", async ({ page }) => {
  const errors = await open(page);
  await expect(page.locator(".page-link")).toHaveCount(2);
  await page.locator(".page-link").first().click();
  await expect(pageNumber(page)).toHaveValue("4");
  await goTo(page, 1);
  await page.locator(".page-link").nth(1).click();
  await expect(page.getByText("Open this link?")).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(errors).toEqual([]);
});

test("pages can be shown two across, one at a time, fitted and turned", async ({ page }) => {
  const errors = await open(page);
  await page.setViewportSize({ width: 1300, height: 850 });
  const viewer = (await page.locator(".viewer").boundingBox())!;

  await view(page, /Two pages side by side/);
  await expect(page.locator(".page-row").first().locator(".page")).toHaveCount(2);
  await page.keyboard.press("Control+0");
  // Fitted: both pages of the row are wholly inside the viewer.
  await expect.poll(async () => {
    const boxes = await page.locator(".page-row").first().locator(".page").evaluateAll((els) => els.map((e) => e.getBoundingClientRect().toJSON()));
    return boxes.every((b) => b.left >= viewer.x && b.right <= viewer.x + viewer.width && b.top >= viewer.y && b.bottom <= viewer.y + viewer.height);
  }).toBe(true);

  await view(page, /One page at a time/);
  await expect(page.locator(".page-row")).toHaveCount(1);
  await page.locator(".viewer").hover();
  await page.keyboard.press("PageDown");
  await expect(pageNumber(page)).toHaveValue("3");
  await expect(page.locator(".page-row")).toHaveCount(1);
  await page.mouse.wheel(0, 600);
  await expect(pageNumber(page)).toHaveValue("5");
  await page.waitForTimeout(400);
  await page.mouse.wheel(0, -600);
  await expect(pageNumber(page)).toHaveValue("3");
  await page.keyboard.press("Home");
  await expect(pageNumber(page)).toHaveValue("1");

  await view(page, /Two pages side by side/);
  await view(page, /Rotate view clockwise/);
  const turned = (await page.locator(".viewer .page").first().boundingBox())!;
  expect(turned.width).toBeGreaterThan(turned.height);
  // Still fitted after the turn.
  expect(turned.x + turned.width).toBeLessThanOrEqual(viewer.x + viewer.width);

  // A drawing made on a turned page lands where it was drawn (its box is a little larger than the stroke).
  await page.locator('nav.rail .rail-item > button[aria-label="Draw"]').first().click();
  const [x0, y0, x1, y1] = [turned.x + 100, turned.y + 300, turned.x + 220, turned.y + 380];
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  await page.mouse.move(x1, y1, { steps: 8 });
  await page.mouse.up();
  const drawn = page.locator(".viewer .page").first().locator(".annot-hit");
  await expect(drawn).toHaveCount(1);
  const box = (await drawn.boundingBox())!;
  expect(Math.abs(box.x - x0)).toBeLessThan(20);
  expect(Math.abs(box.y - y0)).toBeLessThan(20);
  expect(Math.abs(box.x + box.width - x1)).toBeLessThan(20);
  expect(Math.abs(box.y + box.height - y1)).toBeLessThan(20);
  // Turned back, it is still on the same part of the page: the turn was only a way of looking.
  await view(page, /Rotate view counterclockwise/);
  const upright = (await page.locator(".viewer .page").first().boundingBox())!;
  const back = (await drawn.boundingBox())!;
  const k = upright.height / turned.width;
  expect(Math.abs(back.x - upright.x - (y0 - turned.y) * k)).toBeLessThan(22);
  expect(Math.abs(upright.y + upright.height - (back.y + back.height) - (x0 - turned.x) * k)).toBeLessThan(22);
  expect(errors).toEqual([]);
});

test("full screen shows the pages alone, and Esc leaves it", async ({ page }) => {
  await open(page);
  await page.keyboard.press("F11");
  await expect(page.locator(".app.full-screen")).toHaveCount(1);
  await expect(page.locator(".bars")).toBeHidden();
  await expect(page.locator(".page-row")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(page.locator(".app.full-screen")).toHaveCount(0);
  await expect(page.locator(".bars")).toBeVisible();
  // Back to all pages in one column.
  await expect.poll(() => page.locator(".page-row").count()).toBeGreaterThan(1);
});

/** Drop a file served by the dev server onto the document in front, as from the desktop. */
const drop = (page: Page, url: string) =>
  page.evaluate(async (address) => {
    const blob = await (await fetch(address)).blob();
    const data = new DataTransfer();
    data.items.add(new File([blob], address.split("/").pop()!, { type: "application/pdf" }));
    document.querySelector(".app:not([data-behind]) .viewer")!.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
  }, url);
/** The document in front. */
const front = (page: Page) => page.locator(".app:not([data-behind])");

test("a second document opens in its own tab, and each keeps its place and its changes", async ({ page }) => {
  const errors = await open(page);
  await goTo(page, 5);
  await drop(page, "/dev/sample.pdf");
  await expect(page.getByRole("tab")).toHaveCount(2);
  await expect(page.getByRole("tab", { selected: true })).toHaveText("sample.pdf");
  await expect(front(page).locator(".page-nav")).toContainText("/ 6");
  await expect.poll(() => front(page).locator(".viewer canvas").first().evaluate((c: HTMLCanvasElement) => c.width)).toBeGreaterThan(0);

  // An edit here is this document's alone.
  await front(page).locator('nav.rail .rail-item > button[aria-label="Draw"]').first().click();
  const sheet = (await front(page).locator(".viewer .page").first().boundingBox())!;
  await page.mouse.move(sheet.x + 150, sheet.y + 300);
  await page.mouse.down();
  await page.mouse.move(sheet.x + 300, sheet.y + 380, { steps: 6 });
  await page.mouse.up();
  await expect(front(page).locator(".status")).toContainText("(unsaved)");
  await expect(page.getByRole("tab", { selected: true })).toContainText("•");

  // The first document is as it was left: on page 5, unchanged.
  await page.getByRole("tab", { name: "tier1.pdf" }).click();
  await expect(front(page).locator(".status")).toHaveText("tier1.pdf");
  await expect(front(page).locator(".page-nav input")).toHaveValue("5");
  await expect(page).toHaveTitle(/tier1\.pdf/);
  // Keys go to the document in front only.
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+Tab");
  await expect(page.getByRole("tab", { selected: true })).toContainText("sample.pdf");
  await expect(front(page).locator(".status")).toContainText("(unsaved)");

  // Closing a tab with unsaved changes asks first.
  await page.keyboard.press("Control+w");
  await expect(front(page).getByText("Save changes to sample.pdf?")).toBeVisible();
  await front(page).getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("tab")).toHaveCount(2);
  await page.getByRole("button", { name: "Close sample.pdf" }).click();
  await front(page).getByRole("button", { name: "Do not save" }).click();
  await expect(page.getByRole("tab")).toHaveCount(1);
  await expect(front(page).locator(".status")).toHaveText("tier1.pdf");
  await expect(front(page).locator(".page-nav input")).toHaveValue("5");
  expect(errors).toEqual([]);
});

test("a tab left behind for a while draws again when it comes back", async ({ page }) => {
  const errors = await open(page);
  await page.clock.install();
  await drop(page, "/dev/sample.pdf");
  await expect(page.getByRole("tab")).toHaveCount(2);
  await expect.poll(() => front(page).locator(".viewer canvas").first().evaluate((c: HTMLCanvasElement) => c.width)).toBeGreaterThan(0);
  // Long enough for the first document's drawing engines to be let go.
  await page.clock.fastForward(30_000);
  await page.getByRole("tab", { name: "tier1.pdf" }).click();
  await goTo(page, 6);
  await expect.poll(() => front(page).locator(".viewer .page canvas:not(.detail)").last().evaluate((c: HTMLCanvasElement) => c.width), { timeout: 20_000 }).toBeGreaterThan(0);
  // And layers set before are still as set: here, straight to a change that must be drawn.
  await goTo(page, 1);
  await panel(page, "Layers");
  await front(page).getByLabel("Grid").click();
  await expect.poll(() => front(page).locator(".viewer .page canvas").first().evaluate((c: HTMLCanvasElement) => {
    const data = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i + 1] > 100 && data[i] < 60 && data[i + 2] < 60) n++;
    return n;
  }), { timeout: 20_000 }).toBeGreaterThan(1000);
  expect(errors).toEqual([]);
});

test("printing draws the chosen pages and hands them to the system's print dialog", async ({ page }) => {
  // In place of the system dialog: note what was there to print.
  await page.addInitScript(() => {
    window.print = () => {
      const sheets = [...document.querySelectorAll(".print-job .print-sheet img")] as HTMLImageElement[];
      (window as unknown as { printed: unknown }).printed = sheets.map((img) => [img.naturalWidth, img.naturalHeight]);
      window.dispatchEvent(new Event("afterprint"));
    };
  });
  const errors = await open(page);
  await page.keyboard.press("Control+p");
  const dialog = page.getByRole("dialog");
  await dialog.getByText("Range", { exact: true }).click();
  await dialog.getByLabel("Page range").fill("2-3, 6");
  await dialog.getByRole("button", { name: "Print" }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { printed?: number[][] }).printed), { timeout: 30_000 }).toBeTruthy();
  const printed = await page.evaluate(() => (window as unknown as { printed: number[][] }).printed);
  // Three letter pages at 150 dots to the inch.
  expect(printed).toEqual([[1275, 1650], [1275, 1650], [1275, 1650]]);
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".print-job")).toHaveCount(0);
  expect(errors).toEqual([]);
});
