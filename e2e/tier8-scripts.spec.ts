/// Document JavaScript in a real browser: the sandbox loading in the engine's
/// worker; a document's open script; custom field scripts when a field is
/// filled in; a button's script; the list of scripts and editing them; the
/// console; and the setting that turns scripts off. The document is made here
/// with MuPDF and served to the page in place of a file.
import { expect, test, type Page } from "@playwright/test";

async function document(): Promise<Buffer> {
  const mupdf = await import("mupdf");
  const d = new mupdf.PDFDocument();
  const page = d.addPage([0, 0, 612, 792], 0, d.newDictionary(), "");
  d.insertPage(-1, page);
  const annots = d.newArray();
  const fields = d.newArray();
  const co = d.newArray();
  const js = (script: string) => {
    const action = d.newDictionary();
    action.put("S", d.newName("JavaScript"));
    action.put("JS", d.newString(script));
    return action;
  };
  const field = (name: string, top: number, type: "Tx" | "Btn", scripts: Record<string, string> = {}, click?: string) => {
    const w = d.newDictionary();
    w.put("Type", d.newName("Annot"));
    w.put("Subtype", d.newName("Widget"));
    const rect = d.newArray();
    for (const n of [72, 792 - top - 24, 300, 792 - top]) rect.push(n);
    w.put("Rect", rect);
    w.put("P", page);
    w.put("F", 4);
    w.put("FT", d.newName(type));
    if (type === "Btn") w.put("Ff", 1 << 16);
    w.put("T", d.newString(name));
    w.put("DA", d.newString("/Helv 12 Tf 0 g"));
    if (click) w.put("A", js(click));
    const aa = d.newDictionary();
    for (const [key, script] of Object.entries(scripts)) aa.put(key, js(script));
    if (Object.keys(scripts).length) w.put("AA", aa);
    const ref = d.addObject(w);
    annots.push(ref);
    fields.push(ref);
    if (scripts.C) co.push(ref);
  };
  field("price", 72, "Tx");
  field("total", 120, "Tx", { C: "event.value = AFMakeNumber(getField('price').value) * 2" });
  field("age", 168, "Tx", { V: "if (event.value < 18) { app.alert('Adults only'); event.rc = false; }" });
  field("go", 216, "Btn", {}, "app.alert('Button says ' + twice(21))");
  page.put("Annots", annots);
  const form = d.newDictionary();
  form.put("Fields", fields);
  form.put("CO", co);
  const dr = d.newDictionary();
  const fonts = d.newDictionary();
  fonts.put("Helv", d.addSimpleFont(new mupdf.Font("Helvetica")));
  dr.put("Font", fonts);
  form.put("DR", dr);
  const root = d.getTrailer().get("Root");
  root.put("AcroForm", d.addObject(form));
  root.put("OpenAction", js("app.alert('Welcome to the form')"));
  const names = d.newDictionary();
  const tree = d.newDictionary();
  const pairs = d.newArray();
  pairs.push(d.newString("helpers"));
  pairs.push(d.addObject(js("function twice(x) { return x * 2; }")));
  tree.put("Names", pairs);
  names.put("JavaScript", tree);
  root.put("Names", names);
  return Buffer.from(d.saveToBuffer("").asUint8Array().slice());
}

async function open(page: Page) {
  const errors: string[] = [];
  page.on("console", (msg) => msg.type() === "error" && errors.push(msg.text()));
  page.on("pageerror", (err) => errors.push(String(err)));
  await page.setViewportSize({ width: 1400, height: 900 });
  const body = await document();
  await page.route((url) => url.pathname === "/dev/scripted.pdf", (route) => route.fulfill({ body, contentType: "application/pdf" }));
  await page.goto("/?open=/dev/scripted.pdf");
  await expect(page.locator(".page-nav")).toContainText("/ 1", { timeout: 45_000 });
  await expect(page.locator(".field-hit").first()).toBeVisible({ timeout: 30_000 });
  return errors;
}

const tools = async (page: Page, item: RegExp) => {
  await page.getByRole("toolbar", { name: "Document" }).getByRole("button", { name: "Tools", exact: true }).click();
  await page.getByRole("menuitem", { name: item }).or(page.getByRole("menuitemcheckbox", { name: item })).click();
};
const dialog = (page: Page) => page.getByRole("dialog");
const notice = (page: Page) => page.locator(".scripts-notice");
/** Type a value into the nth field of the page. */
async function fill(page: Page, nth: number, value: string) {
  await page.locator(".field-hit").nth(nth).click();
  const editor = page.locator(".annot-editor.field");
  await editor.fill(value);
  await editor.press("Enter");
}
async function evaluate(page: Page, code: string) {
  await tools(page, /JavaScript console/);
  await dialog(page).getByLabel("Code to run").fill(code);
  await dialog(page).getByLabel("Code to run").press("Control+Enter");
  const last = dialog(page).locator(".scripts-output pre").last();
  await expect(last).not.toHaveClass("input");
  const text = await last.textContent();
  await dialog(page).getByRole("button", { name: "Close", exact: true }).click();
  return text;
}

test("runs a document's scripts as it is opened, filled in and clicked", async ({ page }) => {
  const errors = await open(page);
  await expect(notice(page)).toContainText("Welcome to the form");
  await notice(page).getByRole("button", { name: "Close" }).click();

  await fill(page, 0, "25");
  await expect.poll(() => evaluate(page, "getField('total').value")).toBe("50");

  await fill(page, 2, "12");
  await expect(page.getByText("Adults only").first()).toBeVisible();
  expect(await evaluate(page, "getField('age').valueAsString === ''")).toBe("true");

  await page.getByRole("button", { name: "Button go" }).click();
  await expect(notice(page).last()).toContainText("Button says 42");

  expect(await evaluate(page, "this.submitForm('https://example.com'); 'after'")).toBe("after");
  await expect(notice(page).last()).toContainText("Doc.submitForm");
  expect(errors).toEqual([]);
});

test("lists the scripts, changes them and removes them", async ({ page }) => {
  const errors = await open(page);
  await notice(page).getByRole("button", { name: "Close" }).click();
  await tools(page, /Document scripts…/);
  const tree = dialog(page).getByRole("navigation", { name: "Scripts in this document" });
  for (const name of ["helpers", "Document: When opened", "Field total: Calculate", "Field age: Validate", "Field go: Click"]) {
    await expect(tree.getByRole("button", { name, exact: true })).toBeVisible();
  }
  await tree.getByRole("button", { name: "Field total: Calculate" }).click();
  await dialog(page).getByRole("textbox", { name: "Script", exact: true }).fill("event.value = AFMakeNumber(getField('price').value) * 3");
  await dialog(page).getByRole("button", { name: "Save script" }).click();
  await expect(dialog(page).getByRole("button", { name: "Save script" })).toBeDisabled();

  await dialog(page).getByLabel("Name", { exact: true }).fill("mine");
  await dialog(page).getByRole("button", { name: "Add", exact: true }).click();
  await expect(tree.getByRole("button", { name: "mine", exact: true })).toBeVisible();
  await dialog(page).getByRole("button", { name: "Close", exact: true }).click();

  await fill(page, 0, "10");
  await expect.poll(() => evaluate(page, "getField('total').value")).toBe("30");

  await tools(page, /Document scripts…/);
  await dialog(page).getByRole("button", { name: "Remove all scripts" }).click();
  await page.getByRole("button", { name: "Remove all", exact: true }).click();
  await expect(tree).toContainText("This document has no scripts.");
  expect(errors).toEqual([]);
});

test("runs nothing when turned off, and says so", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("pdf-editor.run-scripts", "off"));
  const errors = await open(page);
  await expect(notice(page)).toContainText("has scripts. The program does not run them.");
  await expect(page.getByRole("button", { name: "Button go" })).toHaveCount(0);
  await fill(page, 2, "12");
  await expect(page.getByText("Adults only")).toHaveCount(0);
  await notice(page).getByRole("button", { name: "Run document scripts" }).click();
  await expect(page.getByRole("button", { name: "Button go" })).toBeVisible();
  // Turned on, the document's open script runs.
  await expect(notice(page)).toContainText("Welcome to the form");
  expect(errors).toEqual([]);
});

/** A form with a script for typing, a check box's click, a button that asks, and one for saving and printing. */
async function lively(): Promise<Buffer> {
  const mupdf = await import("mupdf");
  const d = new mupdf.PDFDocument();
  const page = d.addPage([0, 0, 612, 792], 0, d.newDictionary(), "");
  d.insertPage(-1, page);
  const annots = d.newArray();
  const fields = d.newArray();
  const js = (script: string) => {
    const action = d.newDictionary();
    action.put("S", d.newName("JavaScript"));
    action.put("JS", d.newString(script));
    return action;
  };
  const field = (name: string, top: number, type: "Tx" | "Btn", flags: number, scripts: Record<string, string> = {}) => {
    const w = d.newDictionary();
    w.put("Type", d.newName("Annot"));
    w.put("Subtype", d.newName("Widget"));
    const rect = d.newArray();
    for (const n of [72, 792 - top - 24, type === "Btn" && !flags ? 96 : 300, 792 - top]) rect.push(n);
    w.put("Rect", rect);
    w.put("P", page);
    w.put("F", 4);
    w.put("FT", d.newName(type));
    if (flags) w.put("Ff", flags);
    w.put("T", d.newString(name));
    w.put("DA", d.newString("/Helv 12 Tf 0 g"));
    if (type === "Btn" && !flags) {
      const normal = d.newDictionary();
      for (const state of ["Yes", "Off"]) {
        const form = d.newDictionary();
        form.put("Type", d.newName("XObject"));
        form.put("Subtype", d.newName("Form"));
        const box = d.newArray();
        for (const n of [0, 0, 24, 24]) box.push(n);
        form.put("BBox", box);
        normal.put(state, d.addStream("", form));
      }
      const ap = d.newDictionary();
      ap.put("N", normal);
      w.put("AP", ap);
      w.put("AS", d.newName("Off"));
    }
    const aa = d.newDictionary();
    for (const [key, script] of Object.entries(scripts)) aa.put(key, js(script));
    if (Object.keys(scripts).length) w.put("AA", aa);
    const ref = d.addObject(w);
    annots.push(ref);
    fields.push(ref);
  };
  field("code", 72, "Tx", 0, { K: "if (!event.willCommit) { if (/[0-9]/.test(event.change)) event.rc = false; event.change = event.change.toUpperCase(); }" });
  field("seen", 120, "Tx", 0);
  field("agree", 168, "Btn", 0, { U: "getField('seen').value = 'agreed ' + event.target.value" });
  field("ask", 216, "Btn", 1 << 16, {
    U: "getField('seen').value = app.alert('Keep it?', 2, 2) === 4 ? 'kept' : 'dropped'; app.setTimeOut('getField(\"seen\").value += \" later\"', 200)",
  });
  field("stamp", 264, "Tx", 0);
  page.put("Annots", annots);
  const form = d.newDictionary();
  form.put("Fields", fields);
  const dr = d.newDictionary();
  const fonts = d.newDictionary();
  fonts.put("Helv", d.addSimpleFont(new mupdf.Font("Helvetica")));
  dr.put("Font", fonts);
  form.put("DR", dr);
  const root = d.getTrailer().get("Root");
  root.put("AcroForm", d.addObject(form));
  const aa = d.newDictionary();
  aa.put("WS", js("getField('stamp').value = 'saving'"));
  aa.put("DS", js("app.alert('Saved')"));
  aa.put("WP", js("app.alert('Printing')"));
  aa.put("DP", js("app.alert('Printed')"));
  aa.put("WC", js("app.alert('Closing?', 2, 2)"));
  root.put("AA", aa);
  return Buffer.from(d.saveToBuffer("").asUint8Array().slice());
}

test("types, clicks, asks, waits, saves, prints and closes with the document's scripts", async ({ page }) => {
  const body = await lively();
  await page.addInitScript(() => {
    window.print = () => window.dispatchEvent(new Event("afterprint"));
    // A download stands in for saving: what would be written is kept here.
    (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker = undefined;
  });
  const errors: string[] = [];
  page.on("console", (msg) => msg.type() === "error" && errors.push(msg.text()));
  page.on("pageerror", (err) => errors.push(String(err)));
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.route((url) => url.pathname === "/dev/lively.pdf", (route) => route.fulfill({ body, contentType: "application/pdf" }));
  await page.goto("/?open=/dev/lively.pdf");
  await expect(page.locator(".field-hit").first()).toBeVisible({ timeout: 45_000 });

  await page.locator(".field-hit").first().click();
  const editor = page.locator(".annot-editor.field");
  await editor.pressSequentially("ab1c2d");
  await expect(editor).toHaveValue("ABCD");
  await editor.press("Home");
  await editor.press("Delete");
  await editor.pressSequentially("z");
  await editor.press("Enter");
  await expect.poll(() => evaluate(page, "getField('code').value")).toBe("ZBCD");

  await page.locator(".field-hit.checkbox").click();
  await expect.poll(() => evaluate(page, "getField('seen').value")).toBe("agreed Yes");

  await page.getByRole("button", { name: "Button ask" }).click();
  await expect(dialog(page)).toContainText("Keep it?");
  await dialog(page).getByRole("button", { name: "No", exact: true }).click();
  await expect.poll(() => evaluate(page, "getField('seen').value")).toBe("dropped later");

  const [download] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("Control+s")]);
  await expect(notice(page).filter({ hasText: "Saved" })).toBeVisible();
  const chunks: Buffer[] = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk as Buffer);
  const mupdf = await import("mupdf");
  const saved = mupdf.Document.openDocument(Buffer.concat(chunks), "application/pdf").asPDF()!;
  const widgets = (saved.loadPage(0) as InstanceType<typeof mupdf.PDFPage>).getWidgets();
  expect(widgets.find((w) => w.getName() === "stamp")!.getValue()).toBe("saving");

  await page.keyboard.press("Control+p");
  await dialog(page).getByRole("button", { name: "Print", exact: true }).click();
  await expect(notice(page).filter({ hasText: "Printing" })).toBeVisible();
  await expect(notice(page).filter({ hasText: "Printed" })).toBeVisible();

  await page.getByRole("button", { name: /^Close lively/ }).click();
  await expect(dialog(page)).toContainText("Closing?");
  await dialog(page).getByRole("button", { name: "Yes", exact: true }).click();
  await expect(page.getByRole("heading", { name: "No document open" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("adds a script to a field and to a page from the list", async ({ page }) => {
  const errors = await open(page);
  await notice(page).getByRole("button", { name: "Close" }).click();
  await tools(page, /Document scripts…/);
  const choose = async (label: string, option: string) => {
    await dialog(page).getByRole("combobox", { name: label, exact: true }).click();
    await page.getByRole("option", { name: option, exact: true }).click();
  };
  const tree = dialog(page).getByRole("navigation", { name: "Scripts in this document" });
  await choose("Add a script", "A form field");
  await choose("When", "Keystroke");
  await dialog(page).getByRole("button", { name: "Add", exact: true }).click();
  await expect(tree.getByRole("button", { name: "Field price: Keystroke" })).toBeVisible();
  await choose("Add a script", "A page");
  await choose("When", "Page closed");
  await dialog(page).getByRole("button", { name: "Add", exact: true }).click();
  await expect(tree.getByRole("button", { name: "Page 1: Page closed" })).toBeVisible();
  expect(errors).toEqual([]);
});
