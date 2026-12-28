/// 3D models, in a real browser: turning on the cube in public/dev/model3d.pdf
/// (made by test/model3d.test.ts), moving it, saved views, ways of drawing, a
/// cross-section, measuring, the list of parts, and adding a model from a file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { cubeMesh, writeU3d } from "../test/model3d-u3d-writer";

async function open(page: Page) {
  await page.addInitScript(() => {
    for (const name of ["showSaveFilePicker", "showOpenFilePicker", "showDirectoryPicker"]) delete (window as unknown as Record<string, unknown>)[name];
  });
  const errors: string[] = [];
  page.on("console", (msg) => msg.type() === "error" && errors.push(msg.text()));
  page.on("pageerror", (err) => errors.push(String(err)));
  await page.goto("/?open=/dev/model3d.pdf");
  await expect(page.locator(".page-nav")).toContainText("/ 2", { timeout: 45_000 });
  return errors;
}

/** What the viewer offers a test, reached through the canvas it draws on. */
interface Probe {
  filled(): number;
  project(point: number[]): [number, number];
  background: number[];
  perspective: boolean;
  renderMode: string;
}
const probe = <T>(canvas: Locator, ask: (viewer: Probe, canvas: HTMLCanvasElement) => T) =>
  canvas.evaluate((c, source) => new Function("viewer", "canvas", `return (${source})(viewer, canvas)`)((c as unknown as { viewer: Probe }).viewer, c) as T, ask.toString());
const filled = (canvas: Locator) => probe(canvas, (viewer) => viewer.filled());
const picture = (canvas: Locator) => probe(canvas, (viewer, c) => (viewer.filled(), c.toDataURL()));
const pick = async (page: Page, menu: string, item: string | RegExp) => {
  await page.getByRole("toolbar", { name: "3D model" }).getByRole("button", { name: menu, exact: true }).click();
  await page.getByRole("menuitemcheckbox", { name: item, exact: true }).click();
  await page.keyboard.press("Escape");
};

async function turnOn(page: Page) {
  await page.getByRole("button", { name: "Show in 3D" }).click();
  const canvas = page.locator(".model-canvas");
  await expect(page.getByRole("toolbar", { name: "3D model" })).toBeVisible({ timeout: 30_000 });
  return canvas;
}

test("turns a model on, moves it, and changes how it is looked at and drawn", async ({ page }) => {
  const errors = await open(page);
  const canvas = await turnOn(page);
  // The cube fills a good part of the picture, on a white background.
  const solid = await filled(canvas);
  expect(solid).toBeGreaterThan(5000);

  // Dragging turns the model: the picture changes.
  const before = await picture(canvas);
  const box = (await canvas.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.6);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 90, box.y + box.height * 0.6 + 30, { steps: 5 });
  await page.mouse.up();
  const turned = await picture(canvas);
  expect(turned).not.toBe(before);
  // The wheel brings it nearer: more of the picture is filled.
  const far = await filled(canvas);
  await page.mouse.wheel(0, -60);
  expect(await filled(canvas)).toBeGreaterThan(far);

  // A saved view: from above, without perspective, on a pale blue background. The cube shows as a square.
  await pick(page, "Views", "Top");
  expect(await probe(canvas, (viewer) => [viewer.perspective, ...viewer.background.map((v) => Math.round(v * 100))])).toEqual([false, 90, 95, 100]);
  const top = await filled(canvas);
  const size = await probe(canvas, (viewer) => {
    const [a, b] = [viewer.project([0, 0, 2]), viewer.project([2, 2, 2])];
    return Math.abs((b[0] - a[0]) * (b[1] - a[1]));
  });
  // Counted in real pixels, measured in CSS ones.
  const ratio = await page.evaluate(() => window.devicePixelRatio);
  expect(top / (size * ratio * ratio)).toBeGreaterThan(0.97);
  expect(top / (size * ratio * ratio)).toBeLessThan(1.03);

  // Back to the first view; as a wireframe far less of the picture is filled.
  await pick(page, "Views", /^Default view/);
  expect(await probe(canvas, (viewer) => viewer.perspective)).toBe(true);
  const whole = await filled(canvas);
  await pick(page, "Rendering mode", "Wireframe");
  const wire = await filled(canvas);
  expect(wire).toBeGreaterThan(100);
  expect(wire).toBeLessThan(whole / 3);
  await pick(page, "Rendering mode", "Solid");
  expect(await filled(canvas)).toBe(whole);

  // A cross-section takes part of the model away; flipped, it takes the other part.
  await pick(page, "Section", "Cut across X");
  const cut = await filled(canvas);
  expect(cut).toBeLessThan(whole * 0.9);
  expect(cut).toBeGreaterThan(whole * 0.1);
  await page.getByRole("toolbar", { name: "3D model" }).getByRole("button", { name: "Flip" }).click();
  await expect.poll(() => filled(canvas)).not.toBe(cut);
  await pick(page, "Section", "No cross section");
  expect(await filled(canvas)).toBe(whole);

  // The way it is looked at now is saved as a view of the document's; the model stays on while the document changes.
  const views = page.getByRole("toolbar", { name: "3D model" }).getByRole("button", { name: "Views", exact: true });
  await views.click();
  await page.getByRole("menuitem", { name: "Save this view…" }).click();
  await page.getByRole("dialog").getByRole("textbox").fill("From the test");
  await page.getByRole("dialog").getByRole("button", { name: "OK" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await views.click();
  await expect(page.getByRole("menuitemcheckbox", { name: "From the test" })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("menuitemcheckbox")).toHaveCount(3);
  await page.keyboard.press("Escape");
  expect(await filled(canvas)).toBe(whole);

  // Turned off, the page shows the model's picture again and the canvas is gone.
  await page.getByRole("toolbar", { name: "3D model" }).getByRole("button", { name: "Close" }).click();
  await expect(canvas).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Show in 3D" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("measures between two corners, and lists the model's parts", async ({ page }) => {
  const errors = await open(page);
  const canvas = await turnOn(page);
  await page.getByRole("toolbar", { name: "3D model" }).getByRole("button", { name: "Measure" }).click();
  const readout = page.getByTestId("model-measure");
  await expect(readout).toContainText("Click two points");
  // Two corners of the cube's top, an edge of 2 apart; each click lands a little inside the model from its corner.
  const places = await probe(canvas, (viewer) => {
    const middle = viewer.project([1, 1, 1]);
    return [[2, 0, 2], [0, 0, 2]].map((corner) => {
      const at = viewer.project(corner);
      const away = Math.hypot(middle[0] - at[0], middle[1] - at[1]);
      return [at[0] + ((middle[0] - at[0]) / away) * 5, at[1] + ((middle[1] - at[1]) / away) * 5];
    });
  });
  const box = (await canvas.boundingBox())!;
  await page.mouse.click(box.x + places[0][0], box.y + places[0][1]);
  await expect(readout).toContainText("second point");
  await page.mouse.click(box.x + places[1][0], box.y + places[1][1]);
  await expect(readout).toHaveText("Distance: 2 (in the model's units)");
  await page.getByRole("toolbar", { name: "3D model" }).getByRole("button", { name: "Measure" }).click();

  // The parts, beside the pages: unticking the cube empties the picture, and "Show all" brings it back.
  const whole = await filled(canvas);
  await page.getByRole("toolbar", { name: "3D model" }).getByRole("button", { name: "Parts" }).click();
  const parts = page.getByRole("list", { name: "Parts" });
  await expect(parts.getByRole("listitem")).toHaveText(["Assembly", "Cube"]);
  await expect(page.getByRole("list", { name: "3D models" })).toContainText("cube.u3d");
  await expect(page.getByRole("list", { name: "3D models" })).toContainText("Page 1 · U3D");
  await parts.getByRole("checkbox", { name: "Show Cube" }).uncheck();
  expect(await filled(canvas)).toBe(0);
  await page.getByRole("button", { name: "Show all" }).click();
  expect(await filled(canvas)).toBe(whole);
  // Picking a part marks it in another colour: the picture changes, though as much of it is filled.
  const plain = await picture(canvas);
  await parts.getByRole("button", { name: "Cube" }).click();
  expect(await picture(canvas)).not.toBe(plain);
  expect(await filled(canvas)).toBe(whole);
  expect(errors).toEqual([]);
});

test("adds a model from a file, with a picture of it for the page", async ({ page }) => {
  const errors = await open(page);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "model3d-")), "added.u3d");
  fs.writeFileSync(file, writeU3d({ nodes: [{ kind: "model", name: "Block", parents: [{ name: "" }], resource: "BlockMesh" }], meshes: [cubeMesh("BlockMesh", 5)] }));
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("toolbar", { name: "Document" }).getByRole("button", { name: "Tools", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Add a 3D model…/ }).click();
  await (await chooser).setFiles(file);
  await page.getByRole("toolbar", { name: "Document" }).getByRole("button", { name: "Tools", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Show 3D models/ }).click();
  const list = page.getByRole("list", { name: "3D models" });
  await expect(list.getByRole("listitem")).toHaveCount(2, { timeout: 30_000 });
  await expect(list).toContainText("added.u3d");
  // The new model can be turned on like any other.
  await list.getByRole("button", { name: /added\.u3d/ }).click();
  await expect(page.getByRole("button", { name: "Show in 3D" }).first()).toBeVisible();
  expect(errors).toEqual([]);
});
