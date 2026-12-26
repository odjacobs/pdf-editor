/// A walk through the app in a real browser: the things a person would
/// notice at once if they broke. Checks that need the large benchmark files
/// are skipped until `npm run bench:corpus` has made them.
import fs from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

const corpus = (name: string) => path.join(import.meta.dirname, "..", "bench", "corpus", name);

/** Open a file served by the dev server and wait until its first page is drawn. */
async function open(page: Page, url: string, pages: number) {
  const errors: string[] = [];
  page.on("console", (msg) => msg.type() === "error" && errors.push(msg.text()));
  page.on("pageerror", (err) => errors.push(String(err)));
  await page.goto("/?open=" + url);
  await expect(page.locator(".page-nav")).toContainText("/ " + pages, { timeout: 45_000 });
  await drawn(page);
  return errors;
}

/** Wait until the first page in the viewer has a picture. */
const drawn = (page: Page) =>
  expect.poll(() => page.locator(".viewer canvas").first().evaluate((c: HTMLCanvasElement) => c.width), { timeout: 30_000 }).toBeGreaterThan(0);

const status = (page: Page) => page.locator(".status");

test("opens a document and draws it", async ({ page }) => {
  const errors = await open(page, "/dev/sample.pdf", 6);
  await expect(status(page)).toHaveText("sample.pdf");
  // The picture is of the page, not a blank sheet.
  const inked = await page.locator(".viewer canvas").first().evaluate((c: HTMLCanvasElement) => {
    const data = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
    let dark = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] < 128) dark++;
    return dark;
  });
  expect(inked).toBeGreaterThan(100);
  expect(errors).toEqual([]);
});

test("draws on a page, undoes and redoes it", async ({ page }) => {
  await open(page, "/dev/sample.pdf", 6);
  await page.locator("nav.rail .rail-item > button[aria-label=\"Draw\"]").first().click();
  const sheet = (await page.locator(".viewer .page").first().boundingBox())!;
  await page.mouse.move(sheet.x + 150, sheet.y + 300);
  await page.mouse.down();
  await page.mouse.move(sheet.x + 300, sheet.y + 380, { steps: 8 });
  await page.mouse.up();
  await expect(status(page)).toContainText("(unsaved)");
  await expect(page.locator(".viewer .page").first().locator(".annot-hit")).toHaveCount(1);
  await page.keyboard.press("Control+z");
  await expect(page.locator(".viewer .page").first().locator(".annot-hit")).toHaveCount(0);
  await expect(status(page)).toHaveText("sample.pdf");
  await page.keyboard.press("Control+y");
  await expect(page.locator(".viewer .page").first().locator(".annot-hit")).toHaveCount(1);
});

test("zooms and goes to a page", async ({ page }) => {
  await open(page, "/dev/sample.pdf", 6);
  await page.keyboard.press("Control+=");
  await expect(page.locator(".zoom-label")).toHaveText("125%");
  await page.locator(".page-nav input").fill("5");
  await page.locator(".page-nav input").press("Enter");
  await expect(page.locator(".thumb.current")).toHaveText("5");
  await expect(page.locator(".page-nav input")).toHaveValue("5");
});

test("rotates and deletes pages from the thumbnail panel", async ({ page }) => {
  await open(page, "/dev/sample.pdf", 6);
  const before = (await page.locator(".viewer .page").first().boundingBox())!;
  await page.getByRole("button", { name: "Rotate right" }).click();
  await expect.poll(async () => (await page.locator(".viewer .page").first().boundingBox())!.width).toBeGreaterThan(before.width);
  await page.keyboard.press("Control+z");
  await page.locator(".thumb").nth(1).click();
  await page.keyboard.press("Delete");
  await expect(page.locator(".page-nav")).toContainText("/ 5");
});

test("shows the fields of a form", async ({ page }) => {
  await open(page, "/dev/form.pdf", 1);
  await expect(page.locator(".field-hit").first()).toBeAttached();
});

test.describe("large files", () => {
  test("a 5,000-page document keeps only the pages near the screen", async ({ page }) => {
    test.skip(!fs.existsSync(corpus("text-5000.pdf")), "benchmark files not generated");
    const errors = await open(page, "/bench/corpus/text-5000.pdf", 5000);
    expect(await page.locator(".viewer .page").count()).toBeLessThan(8);
    expect(await page.locator(".thumb").count()).toBeLessThan(30);
    await page.locator(".page-nav input").fill("5000");
    await page.locator(".page-nav input").press("Enter");
    await expect(page.locator(".thumb.current")).toHaveText("5000");
    await drawn(page);
    // What grows with the document is the pages and the panel beside them; the menus and tool rail are the same for any file.
    expect(await page.locator(".viewer *, .side-panel *").count()).toBeLessThan(600);
    expect(errors).toEqual([]);
  });

  test("every page of a 5,000-page document can be reached at the highest zoom", async ({ page }) => {
    test.skip(!fs.existsSync(corpus("text-5000.pdf")), "benchmark files not generated");
    const errors = await open(page, "/bench/corpus/text-5000.pdf", 5000);
    for (let i = 0; i < 7; i++) await page.keyboard.press("Control+=");
    await expect(page.locator(".zoom-label")).toHaveText("800%");
    // Taller than any browser lays out: the scrolling area is capped instead.
    expect(await page.locator(".pages").evaluate((el) => el.clientHeight)).toBeLessThanOrEqual(8_000_000);
    /** Whether a page's picture is drawn under the middle of the viewer. */
    const pageInView = () =>
      page.evaluate(() => {
        const box = document.querySelector(".viewer")!.getBoundingClientRect();
        const el = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        const canvas = el?.closest(".page")?.querySelector("canvas");
        return !!canvas && canvas.width > 0;
      });
    for (const target of ["5000", "2500", "1"]) {
      await page.locator(".page-nav input").fill(target);
      await page.locator(".page-nav input").press("Enter");
      await expect(page.locator(".thumb.current")).toHaveText(target);
      await expect.poll(pageInView, { timeout: 15_000 }).toBe(true);
    }
    // The wheel moves the view by what it says, not by a multiple of it.
    await page.locator(".page-nav input").fill("2500");
    await page.locator(".page-nav input").press("Enter");
    const top = () => page.locator(".viewer .page").first().evaluate((el) => el.getBoundingClientRect().top);
    await expect.poll(pageInView, { timeout: 15_000 }).toBe(true);
    const before = await top();
    await page.locator(".viewer").hover();
    await page.mouse.wheel(0, 300);
    await expect.poll(async () => before - (await top())).toBe(300);
    // Once scrolling pauses the scroll bar is put back in step, and the view does not move.
    await page.waitForTimeout(500);
    expect(before - (await top())).toBe(300);
    await expect(page.locator(".thumb.current")).toHaveText("2500");
    // From there to the end by the End of the scroll bar.
    await page.locator(".viewer").evaluate((el) => (el.scrollTop = el.scrollHeight));
    await expect(page.locator(".thumb.current")).toHaveText("5000");
    await expect.poll(pageInView, { timeout: 15_000 }).toBe(true);
    expect(errors).toEqual([]);
  });

  test("a 500 MB scan opens, takes an edit and undoes it", async ({ page }) => {
    test.skip(!fs.existsSync(corpus("scan-500mb.pdf")), "benchmark files not generated");
    const errors = await open(page, "/bench/corpus/scan-500mb.pdf", 466);
    await page.locator("nav.rail .rail-item > button[aria-label=\"Draw\"]").first().click();
    const sheet = (await page.locator(".viewer .page").first().boundingBox())!;
    await page.mouse.move(sheet.x + 150, sheet.y + 200);
    await page.mouse.down();
    await page.mouse.move(sheet.x + 320, sheet.y + 330, { steps: 6 });
    await page.mouse.up();
    await expect(status(page)).toContainText("(unsaved)");
    await page.keyboard.press("Control+z");
    await expect(status(page)).toHaveText("scan-500mb.pdf");
    expect(errors).toEqual([]);
  });

  test("saving a large file adds to it in place, and the history survives", async ({ page }) => {
    test.skip(!fs.existsSync(corpus("scan-60mb.pdf")), "benchmark files not generated");
    const errors = await open(page, "/dev/sample.pdf", 6);
    // A real file the app may write to: one in the browser's private file system.
    const size = await page.evaluate(async () => {
      const blob = await (await fetch("/bench/corpus/scan-60mb.pdf")).blob();
      const dir = await navigator.storage.getDirectory();
      const handle = await dir.getFileHandle("large.pdf", { create: true });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      await (window as unknown as { __openHandle: (h: FileSystemFileHandle) => Promise<unknown> }).__openHandle(handle);
      return blob.size;
    });
    await expect(status(page)).toHaveText("large.pdf", { timeout: 30_000 });
    await drawn(page);
    const onDisk = () =>
      page.evaluate(async (original) => {
        // Looked at while a save is replacing it, the file may not be readable for a moment: that is "not yet", not a failure.
        try {
          const dir = await navigator.storage.getDirectory();
          const file = await (await dir.getFileHandle("large.pdf")).getFile();
          const added = await file.slice(original).text();
          return { grew: file.size - original, complete: file.size === original || added.trimEnd().endsWith("%%EOF") };
        } catch {
          return { grew: -1, complete: false };
        }
      }, size);

    await page.locator("nav.rail .rail-item > button[aria-label=\"Draw\"]").first().click();
    const sheet = (await page.locator(".viewer .page").first().boundingBox())!;
    await page.mouse.move(sheet.x + 150, sheet.y + 200);
    await page.mouse.down();
    await page.mouse.move(sheet.x + 320, sheet.y + 330, { steps: 6 });
    await page.mouse.up();
    await expect(status(page)).toContainText("(unsaved)");
    await page.keyboard.press("Control+s");
    await expect(status(page)).toHaveText("large.pdf");
    // The status changes as soon as the engine has the save ready; the file follows.
    await expect.poll(async () => (await onDisk()).grew, { timeout: 15_000 }).toBeGreaterThan(100);
    const first = await onDisk();
    expect(first.complete).toBe(true);
    expect(first.grew).toBeLessThan(20_000);

    // Still reading from the file, now changed, and the edit can still be undone.
    await page.locator(".page-nav input").fill("40");
    await page.locator(".page-nav input").press("Enter");
    await expect(page.locator(".thumb.current")).toHaveText("40");
    await expect
      .poll(() => page.locator(".viewer canvas").evaluateAll((all) => all.some((c) => (c as HTMLCanvasElement).width > 0)), { timeout: 30_000 })
      .toBe(true);
    // Undo is left to the text field while the page number has the focus.
    await page.locator(".page-nav input").blur();
    await page.keyboard.press("Control+z");
    await expect(status(page)).toContainText("(unsaved)");
    await page.keyboard.press("Control+s");
    await expect(status(page)).toHaveText("large.pdf");
    await expect.poll(onDisk, { timeout: 15_000 }).toEqual({ grew: 0, complete: true });
    expect(errors).toEqual([]);
  });

  test("a dense drawing gets a sharp picture of the part on screen", async ({ page }) => {
    test.skip(!fs.existsSync(corpus("vector-sheet.pdf")), "benchmark files not generated");
    const errors = await open(page, "/bench/corpus/vector-sheet.pdf", 1);
    const detail = page.locator(".viewer canvas.detail").first();
    await expect(detail).toBeVisible({ timeout: 30_000 });
    const first = await detail.evaluate((c: HTMLCanvasElement) => c.style.top);
    await page.locator(".viewer").evaluate((v) => v.scrollBy(0, 3000));
    await expect.poll(() => detail.evaluate((c: HTMLCanvasElement) => c.style.top), { timeout: 30_000 }).not.toBe(first);
    expect(errors).toEqual([]);
  });
});

test("zooming with the wheel keeps what is under the pointer under it", async ({ page }) => {
  await open(page, "/dev/sample.pdf", 6);
  // Scroll down a little first, so that the place kept is not simply the top of the document.
  await page.locator(".viewer").hover();
  await page.mouse.wheel(0, 500);
  const viewer = (await page.locator(".viewer").boundingBox())!;
  /** The place on its page, as fractions of the page, of what is under a point of the window. */
  const under = (x: number, y: number) =>
    page.evaluate(
      ([px, py]) => {
        const el = document.elementFromPoint(px, py)?.closest(".page");
        if (!el) return null;
        const box = el.getBoundingClientRect();
        return [(px - box.left) / box.width, (py - box.top) / box.height];
      },
      [x, y],
    );
  // Off to one side and low down: far from the corner the view used to be kept by.
  const at = { x: viewer.x + viewer.width * 0.62, y: viewer.y + viewer.height * 0.7 };
  await page.mouse.move(at.x, at.y);
  await page.keyboard.down("Control");
  // First until the page is wider than the viewer: while it fits it stays in the middle, and cannot follow the pointer sideways.
  for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -100);
  await expect(page.locator(".zoom-label")).toHaveText("177%");
  const before = (await under(at.x, at.y))!;
  expect(before).not.toBeNull();
  // Three notches of a wheel in; then pinched out a little, as a trackpad sends it.
  for (let i = 0; i < 3; i++) await page.mouse.wheel(0, -100);
  await expect(page.locator(".zoom-label")).toHaveText("236%");
  const zoomedIn = (await under(at.x, at.y))!;
  expect(Math.abs(zoomedIn[0] - before[0])).toBeLessThan(0.005);
  expect(Math.abs(zoomedIn[1] - before[1])).toBeLessThan(0.005);
  for (let i = 0; i < 10; i++) await page.mouse.wheel(0, 4);
  await page.keyboard.up("Control");
  await expect(page.locator(".zoom-label")).not.toHaveText("236%");
  const after = (await under(at.x, at.y))!;
  expect(Math.abs(after[0] - before[0])).toBeLessThan(0.005);
  expect(Math.abs(after[1] - before[1])).toBeLessThan(0.005);
});
