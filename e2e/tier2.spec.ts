/// Commenting and review, in a real browser: the tools that mark a page up,
/// the list of comments with its replies, and comments sent to and taken from
/// other PDF programs. Works on public/dev/tier1.pdf.
import fs from "node:fs";
import { expect, test, type Page } from "@playwright/test";

async function open(page: Page) {
  // Without a save dialog to work, the browser's download is used.
  await page.addInitScript(() => delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker);
  const errors: string[] = [];
  page.on("console", (msg) => msg.type() === "error" && errors.push(msg.text()));
  page.on("pageerror", (err) => errors.push(String(err)));
  await page.goto("/?open=/dev/tier1.pdf");
  await expect(page.locator(".page-nav")).toContainText("/ 6", { timeout: 45_000 });
  await expect.poll(() => page.locator(".viewer canvas").first().evaluate((c: HTMLCanvasElement) => c.width), { timeout: 30_000 }).toBeGreaterThan(0);
  return errors;
}

/** A place on the first page, given in points from its top-left corner, as a place in the window. */
async function at(page: Page, x: number, y: number) {
  const box = (await page.locator(".viewer .page").first().boundingBox())!;
  const scale = box.width / 612;
  return { x: box.x + x * scale, y: box.y + y * scale };
}
const click = async (page: Page, x: number, y: number, options: { clickCount?: number } = {}) => {
  const p = await at(page, x, y);
  await page.mouse.click(p.x, p.y, options);
};
const drag = async (page: Page, from: [number, number], to: [number, number]) => {
  const [a, b] = [await at(page, ...from), await at(page, ...to)];
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 4 });
  await page.mouse.move(b.x, b.y, { steps: 4 });
  await page.mouse.up();
};

/** Pick a tool from the rail: `group` is the name on its group's button, which shows the tool last used from it. */
async function tool(page: Page, group: string, name = group) {
  const button = page.locator(`nav.rail .rail-item > button[aria-label="${group}"]`).first();
  await button.click();
  if (name === group) return;
  await button.click();
  await page.getByRole("button", { name, exact: true }).last().click();
}
const menu = async (page: Page, top: string, item: RegExp) => {
  await page.getByRole("button", { name: top, exact: true }).click();
  await page.getByRole("menuitem", { name: item }).click();
};
async function showComments(page: Page) {
  await menu(page, "Comment", /Show comments/);
  await expect(page.locator(".comments-panel")).toBeVisible();
}
const status = (page: Page) => page.locator(".comments-status");
const cards = (page: Page) => page.locator(".comments-panel [aria-label*=' on page ']");
const setName = async (page: Page, name: string) => {
  await menu(page, "Edit", /Preferences/);
  await page.getByRole("dialog").getByRole("textbox").fill(name);
  await page.getByRole("button", { name: "OK" }).click();
};
const type = async (page: Page, text: string) => {
  const editor = page.locator(".annot-editor");
  await expect(editor).toBeFocused();
  await editor.fill(text);
  await editor.press("Control+Enter");
  await expect(editor).toHaveCount(0);
};

test("a note is listed with its author, answered, edited and deleted from the list", async ({ page }) => {
  const errors = await open(page);
  await setName(page, "Robin");
  await showComments(page);
  await expect(page.locator(".comments-panel")).toContainText("This document has no comments.");

  await tool(page, "Sticky note");
  await click(page, 400, 300);
  await type(page, "Check this count");
  await expect(status(page)).toHaveText("1 comment on 1 page");
  const card = cards(page).first();
  await expect(card).toHaveAttribute("aria-label", "Sticky note by Robin on page 1");
  await expect(card).toContainText("Check this count");

  await card.getByRole("button", { name: "Reply", exact: true }).click();
  await card.getByLabel("Write a reply").fill("Counted twice, it is right");
  await card.getByLabel("Write a reply").press("Enter");
  await expect(card.locator(".comments-replies")).toContainText("Counted twice, it is right");
  await expect(card.locator(".comments-replies")).toContainText("Robin");

  await card.getByRole("button", { name: "Edit comment" }).click();
  await card.locator(".comments-input").fill("Check this count again");
  await card.locator(".comments-input").press("Enter");
  await expect(card).toContainText("Check this count again");
  // The edit is one step back; the reply stays.
  await page.locator(".viewer").hover();
  await page.keyboard.press("Control+z");
  await expect(card).not.toContainText("count again");
  await expect(card.locator(".comments-replies")).toContainText("Counted twice");

  await card.getByRole("button", { name: "Delete comment" }).click();
  await expect(card).toContainText("Delete this comment and its 1 reply?");
  await card.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.locator(".comments-panel")).toContainText("This document has no comments.");
  expect(errors).toEqual([]);
});

test("each markup tool leaves its kind of comment on the page", async ({ page }) => {
  const errors = await open(page);
  await showComments(page);
  const kinds = async () => (await cards(page).evaluateAll((all) => all.map((c) => c.getAttribute("aria-label")!.replace(/ by .*/, "")))).sort();
  const count = async (n: number) => expect(status(page)).toHaveText(`${n} ${n === 1 ? "comment" : "comments"} on 1 page`);

  // Shapes made a corner at a time: Enter, a second click on the last corner, or one on the first, finishes.
  await tool(page, "Draw", "Polygon");
  for (const [x, y] of [[300, 250], [380, 250], [340, 310]]) await click(page, x, y);
  await expect(page.locator(".annot-layer .draft-corner")).toHaveCount(3);
  await page.keyboard.press("Enter");
  await count(1);
  await tool(page, "Polygon", "Cloud");
  for (const [x, y] of [[420, 250], [520, 250], [520, 320], [420, 320], [420, 250]]) await click(page, x, y);
  await count(2);
  await tool(page, "Cloud", "Connected lines");
  for (const [x, y] of [[300, 340], [360, 380], [420, 340], [420, 340]]) await click(page, x, y);
  await count(3);
  // Esc drops a shape that is not finished.
  await tool(page, "Connected lines", "Polygon");
  await click(page, 100, 500);
  await click(page, 150, 500);
  await page.keyboard.press("Escape");
  await expect(page.locator(".annot-layer .draft-corner")).toHaveCount(0);
  await count(3);

  await tool(page, "Sticky note", "Callout");
  await drag(page, [200, 138], [330, 200]);
  await type(page, "This line");
  await count(4);

  // Over the third line of text.
  await tool(page, "Highlight", "Squiggly underline");
  await drag(page, [75, 128], [200, 128]);
  await count(5);
  await tool(page, "Select");
  await tool(page, "Squiggly underline", "Insert text");
  await click(page, 300, 150);
  await type(page, "and weighed");
  await count(6);
  await tool(page, "Insert text", "Replace text");
  await drag(page, [75, 148], [160, 148]);
  await type(page, "Stay");
  // One comment, though two marks: the struck-out text and the mark that carries its replacement.
  await count(7);

  await tool(page, "Approved", "Confidential");
  await click(page, 450, 450);
  await count(8);

  expect(await kinds()).toEqual(
    ["Callout", "Cloud", "Connected lines", "Inserted text", "Polygon", "Replacement text", "Squiggly underline", "Stamp"].sort(),
  );
  await expect(page.locator(".comments-panel")).toContainText("and weighed");
  await expect(page.locator(".comments-panel")).toContainText("Stay");
  // For looking at by eye, and for opening in other programs: KEEP names a folder to leave a picture and the saved file in.
  if (process.env.KEEP) {
    await page.screenshot({ path: process.env.KEEP + "/markup.png" });
    await page.locator(".viewer").hover();
    const [saved] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("Control+s")]);
    await saved.saveAs(process.env.KEEP + "/markup.pdf");
    return;
  }
  // All of it can be taken back, a step at a time.
  await page.locator(".viewer").hover();
  for (let i = 0; i < 8; i++) await page.keyboard.press("Control+z");
  await expect(page.locator(".comments-panel")).toContainText("This document has no comments.");
  expect(errors).toEqual([]);
});

test("measuring gives lengths and areas to the scale chosen", async ({ page }) => {
  const errors = await open(page);
  await showComments(page);
  // An inch on the page, measured in inches.
  await tool(page, "Distance");
  const [a, b] = [await at(page, 300, 300), await at(page, 372, 300)];
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 5 });
  await expect(page.locator(".annot-layer .draft-label")).toHaveText("1 in");
  await page.mouse.up();
  await expect(cards(page).first()).toContainText("1 in");

  // The same inch on a drawing where an inch stands for ten feet.
  await menu(page, "Comment", /Measure to a scale/);
  await page.getByRole("dialog").getByRole("textbox").fill("10 ft");
  await page.getByRole("button", { name: "OK" }).click();
  await tool(page, "Distance");
  await drag(page, [300, 340], [372, 340]);
  await expect(page.locator(".comments-panel")).toContainText("10 ft");

  // A square two inches on a side: 400 square feet.
  await tool(page, "Distance", "Area");
  for (const [x, y] of [[300, 400], [444, 400], [444, 544], [300, 544]]) await click(page, x, y);
  await page.keyboard.press("Enter");
  await expect(page.locator(".comments-panel")).toContainText("400 ft²");
  await expect(status(page)).toHaveText("3 comments on 1 page");
  expect(errors).toEqual([]);
});

test("a file is pinned to the page", async ({ page }) => {
  const errors = await open(page);
  await showComments(page);
  await tool(page, "Sticky note", "Attach file");
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), click(page, 450, 600)]);
  await chooser.setFiles({ name: "counts.txt", mimeType: "text/plain", buffer: Buffer.from("A1 40\nB7 12\n") });
  await expect(status(page)).toHaveText("1 comment on 1 page");
  await expect(cards(page).first()).toHaveAttribute("aria-label", /^Attached file by/);
  expect(errors).toEqual([]);
});

test("comments go out as XFDF and a summary, and come back into a clean copy", async ({ page }) => {
  const errors = await open(page);
  await setName(page, "Robin");
  await tool(page, "Sticky note");
  await click(page, 400, 300);
  await type(page, "Is <b>this</b> right & proper?");
  await tool(page, "Highlight");
  await drag(page, [75, 128], [200, 128]);
  await tool(page, "Select");
  await showComments(page);
  await expect(status(page)).toHaveText("2 comments on 1 page");
  await cards(page).filter({ hasText: "right & proper" }).getByRole("button", { name: "Reply", exact: true }).click();
  await page.getByLabel("Write a reply").fill("Yes");
  await page.getByLabel("Write a reply").press("Enter");
  await expect(page.locator(".comments-replies")).toContainText("Yes");

  const [summary] = await Promise.all([page.waitForEvent("download"), menu(page, "Comment", /summary of comments/)]);
  expect(summary.suggestedFilename()).toBe("tier1 comments.html");
  const html = fs.readFileSync(await summary.path(), "utf8");
  expect(html).toContain("Is &lt;b&gt;this&lt;/b&gt; right &amp; proper?");
  expect(html).not.toContain("<b>this</b>");
  expect(html).toContain("Robin");
  expect(html).toContain("Yes");

  const [xfdf] = await Promise.all([page.waitForEvent("download"), menu(page, "Comment", /Export comments as XFDF/)]);
  expect(xfdf.suggestedFilename()).toBe("tier1.xfdf");
  const xml = fs.readFileSync(await xfdf.path(), "utf8");
  expect(xml).toContain("<highlight");
  expect(xml).toContain('title="Robin"');
  const [fdf] = await Promise.all([page.waitForEvent("download"), menu(page, "Comment", /Export comments as FDF/)]);
  expect(fs.readFileSync(await fdf.path(), "latin1")).toMatch(/^%FDF-/);

  // Into the file as it was before any of this.
  for (const exported of [await xfdf.path(), await fdf.path()]) {
    await open(page);
    await showComments(page);
    await expect(page.locator(".comments-panel")).toContainText("This document has no comments.");
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), menu(page, "Comment", /Import comments/)]);
    await chooser.setFiles(exported);
    await expect(page.getByRole("dialog")).toContainText("3 comments added"); // the reply is one too
    await page.getByRole("button", { name: "OK" }).click();
    await expect(status(page)).toHaveText("2 comments on 1 page");
    const note = cards(page).filter({ hasText: "right & proper" });
    await expect(note).toHaveAttribute("aria-label", "Sticky note by Robin on page 1");
    await expect(note.locator(".comments-replies")).toContainText("Yes");
    // Importing is one step: undone, the copy is clean again.
    await page.locator(".viewer").hover();
    await page.keyboard.press("Control+z");
    await expect(page.locator(".comments-panel")).toContainText("This document has no comments.");
  }
  // An FDF file has no table of where its objects are, and MuPDF says so as it finds them itself.
  const expected = /cannot find startxref|repair/;
  expect(errors.filter((e) => !expected.test(e))).toEqual([]);
});

test("a comment picked in the list is shown and selected on its page", async ({ page }) => {
  const errors = await open(page);
  await page.locator(".app:not([data-behind]) .page-nav input").fill("5");
  await page.locator(".app:not([data-behind]) .page-nav input").press("Enter");
  await expect(page.locator(".app:not([data-behind]) .page-nav input")).toHaveValue("5");
  await tool(page, "Draw", "Rectangle");
  // In the middle of the viewer, which shows page 5.
  const viewer = (await page.locator(".viewer").boundingBox())!;
  const centre = { x: viewer.x + viewer.width / 2, y: viewer.y + viewer.height / 2 };
  await page.mouse.move(centre.x - 40, centre.y - 30);
  await page.mouse.down();
  await page.mouse.move(centre.x + 40, centre.y + 30, { steps: 4 });
  await page.mouse.up();
  await showComments(page);
  await expect(status(page)).toHaveText("1 comment on 1 page");
  await page.locator(".app:not([data-behind]) .page-nav input").fill("1");
  await page.locator(".app:not([data-behind]) .page-nav input").press("Enter");
  await expect(page.locator(".app:not([data-behind]) .page-nav input")).toHaveValue("1");
  await cards(page).first().click();
  await expect(page.locator(".app:not([data-behind]) .page-nav input")).toHaveValue("5");
  await expect(page.locator(".annot-hit.selected")).toBeVisible();
  // Selected, it can be made see-through from the color button.
  await page.getByRole("button", { name: "Color and thickness" }).click();
  const solid = page.getByRole("combobox", { name: "Opacity of the selected comment" });
  await solid.click();
  await page.getByRole("option", { name: "50% opacity" }).click();
  await expect(page.locator(".app:not([data-behind]) .status")).toContainText("(unsaved)");
  await expect(solid).toContainText("50% opacity");
  // And its line made heavier.
  const thickness = page.getByRole("combobox", { name: "Line thickness for drawing tools" });
  await expect(thickness).toContainText("2 pt");
  await thickness.click();
  await page.getByRole("option", { name: "8 pt" }).click();
  await expect(thickness).toContainText("8 pt");
  await page.keyboard.press("Escape");
  await page.locator(".viewer").hover();
  await page.keyboard.press("Control+z");
  await cards(page).first().click();
  await page.getByRole("button", { name: "Color and thickness" }).click();
  await expect(thickness).toContainText("2 pt");
  expect(errors).toEqual([]);
});

test("the Preferences window keeps the name and the choices, and the reload keys do nothing", async ({ page }) => {
  await page.goto("/");
  await page.waitForSelector(".bars");
  await menu(page, "Edit", /Preferences/);
  const window_ = page.getByRole("dialog");
  await window_.getByRole("textbox", { name: "Your name" }).fill("Ada");
  const play = window_.getByRole("checkbox", { name: "Play clips automatically" });
  const before = await play.isChecked();
  await play.click();
  await window_.getByRole("radio", { name: "Millimeters on the page" }).check();
  await page.getByRole("button", { name: "OK" }).click();
  await expect(window_).toBeHidden();
  await page.evaluate(() => ((window as unknown as { kept: boolean }).kept = true));
  await page.keyboard.press("Control+r");
  await page.keyboard.press("F5");
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => (window as unknown as { kept?: boolean }).kept)).toBe(true);
  await menu(page, "Edit", /Preferences/);
  await expect(window_.getByRole("textbox", { name: "Your name" })).toHaveValue("Ada");
  expect(await window_.getByRole("checkbox", { name: "Play clips automatically" }).isChecked()).toBe(!before);
  await expect(window_.getByRole("radio", { name: "Millimeters on the page" })).toBeChecked();
  await window_.screenshot({ path: "bench/.out/preferences.png" });
  await page.getByRole("button", { name: "Cancel" }).click();
});
