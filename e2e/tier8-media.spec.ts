/// Audio and video, in a real browser: playing a clip the document carries,
/// adding a sound and a video through the file chooser, and saving. The clips
/// are made here: a WAV written out by hand, and a second of a canvas recorded
/// by the browser's own MediaRecorder.
import fs from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import * as mupdf from "mupdf";
import { createEngine } from "../src/engine/engine";

/** `seconds` of a quiet 440 Hz tone: 8000 Hz, one channel, 8 bits. */
function tone(seconds: number): Buffer {
  const length = 8000 * seconds;
  const wav = Buffer.alloc(44 + length);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + length, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(length, 40);
  for (let i = 0; i < length; i++) wav[44 + i] = 128 + Math.round(20 * Math.sin((2 * Math.PI * 440 * i) / 8000));
  return wav;
}

/**
 * A document whose first page holds a sound clip, a clip of a kind no webview
 * plays, a clip on the web and a piece of Flash; five blank pages follow.
 */
function fixture(): Buffer {
  const doc = new mupdf.PDFDocument();
  for (let i = 0; i < 6; i++) doc.insertPage(-1, doc.addPage([0, 0, 612, 792], 0, doc.newDictionary(), ""));
  const swf = doc.addEmbeddedFile("game.swf", "application/x-shockwave-flash", new Uint8Array([70, 87, 83]), new Date(), new Date(), true);
  const flash = {
    Type: doc.newName("Annot"),
    Subtype: doc.newName("RichMedia"),
    Rect: [60, 60, 360, 200],
    AP: { N: doc.addStream("0.8 g 0 0 300 140 re f", { Type: doc.newName("XObject"), Subtype: doc.newName("Form"), BBox: [0, 0, 300, 140] }) },
    RichMediaContent: { Assets: { Names: [doc.newString("game.swf"), swf] }, Configurations: [{ Subtype: doc.newName("Flash"), Instances: [{ Subtype: doc.newName("Flash"), Asset: swf }] }] },
  };
  const annots = doc.newArray();
  annots.push(doc.addObject(flash));
  doc.findPage(0).put("Annots", annots);
  const engine = createEngine(mupdf);
  engine.open(doc.saveToBuffer("").asUint8Array().slice());
  const options = { volume: 0.2, repeat: 1, controls: true, autoPlay: false, fit: "contain" } as const;
  engine.insertMedia(0, [60, 60, 360, 120], { name: "tone.wav", bytes: tone(4) }, { ...options, autoPlay: true });
  engine.insertMedia(0, [60, 420, 360, 540], { name: "web.mp4", url: "https://example.invalid/web.mp4" }, options);
  engine.insertMedia(0, [60, 200, 360, 380], { name: "old.wmv", bytes: new Uint8Array([0x30, 0x26, 0xb2, 0x75]) }, options);
  return Buffer.from(engine.save().bytes!);
}

async function open(page: Page) {
  await page.addInitScript(() => {
    for (const name of ["showSaveFilePicker", "showOpenFilePicker", "showDirectoryPicker"]) delete (window as unknown as Record<string, unknown>)[name];
  });
  const errors: string[] = [];
  page.on("console", (msg) => msg.type() === "error" && errors.push(msg.text()));
  page.on("pageerror", (err) => errors.push(String(err)));
  const body = fixture();
  await page.route((url) => url.pathname === "/dev/media.pdf", (route) => route.fulfill({ body, contentType: "application/pdf" }));
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/?open=/dev/media.pdf");
  await expect(page.locator(".page-nav")).toContainText("/ 6", { timeout: 45_000 });
  await expect.poll(() => page.locator(".viewer canvas").first().evaluate((c: HTMLCanvasElement) => c.width), { timeout: 30_000 }).toBeGreaterThan(0);
  return errors;
}

const tool = async (page: Page, name: RegExp) => {
  await page.getByRole("toolbar", { name: "Document" }).getByRole("button", { name: "Tools", exact: true }).click();
  await page.getByRole("menuitem", { name }).or(page.getByRole("menuitemcheckbox", { name })).click();
};
/** Change the choice in the Preferences window. */
const autoPlay = async (page: Page) => {
  await page.getByRole("toolbar", { name: "Document" }).getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("menuitem", { name: /Preferences/ }).click();
  await page.getByRole("dialog").getByRole("checkbox", { name: "Play clips automatically" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "OK" }).click();
};
const dialog = (page: Page) => page.getByRole("dialog");
const time = (page: Page, selector: string) => page.locator(selector).evaluate((m: HTMLMediaElement) => m.currentTime);

async function downloaded(page: Page, start: () => Promise<unknown>) {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), start()]);
  return { name: download.suggestedFilename(), bytes: fs.readFileSync(await download.path()) };
}

/** The clips of a saved file, read back by the engine. */
function clipsIn(bytes: Uint8Array) {
  const engine = createEngine(mupdf);
  engine.open(bytes);
  return { engine, clips: engine.mediaClips(0, 1) };
}

test("plays an embedded sound in place and stops it", async ({ page }) => {
  const errors = await open(page);
  await page.getByRole("button", { name: "Play tone.wav" }).click();
  const audio = page.locator("audio.media-element");
  await expect(audio).toBeVisible();
  await expect.poll(() => time(page, "audio.media-element")).toBeGreaterThan(0.3);
  expect(await audio.evaluate((a: HTMLAudioElement) => [a.paused, a.volume])).toEqual([false, 0.2]);
  await page.keyboard.press("Escape");
  await expect(audio).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Play tone.wav" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("offers another way for a kind it cannot play", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "Play old.wmv" }).click();
  const note = page.getByRole("alert").filter({ hasText: "cannot play this type of video" });
  await expect(note).toBeVisible();
  const saved = await downloaded(page, () => note.getByRole("button", { name: "Save the clip…" }).click());
  expect(saved.name).toBe("old.wmv");
  expect([...saved.bytes]).toEqual([0x30, 0x26, 0xb2, 0x75]);
  const opened = await downloaded(page, () => note.getByRole("button", { name: "Open in the system's player" }).click());
  expect(opened.name).toBe("old.wmv");
});

test("adds a sound and a video, lists them, plays and saves them", async ({ page }) => {
  const errors = await open(page);
  const choose = async (file: { name: string; mimeType: string; buffer: Buffer }) => {
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), dialog(page).getByRole("button", { name: "Select file…" }).click()]);
    await chooser.setFiles(file);
  };

  await tool(page, /^Add sound…/);
  await choose({ name: "bell.wav", mimeType: "audio/wav", buffer: tone(1) });
  await dialog(page).getByRole("button", { name: "Drag to set the area" }).click();
  await expect(dialog(page)).toHaveCount(0);
  const face = (await page.locator(".viewer .page-face").first().boundingBox())!;
  await page.mouse.move(face.x + face.width * 0.6, face.y + face.height * 0.1);
  await page.mouse.down();
  await page.mouse.move(face.x + face.width * 0.7, face.y + face.height * 0.16, { steps: 5 });
  await page.mouse.up();
  const list = page.getByRole("list", { name: "Video and sound" });
  await expect(list.getByRole("listitem")).toHaveCount(5);
  await expect(list).toContainText("bell.wav");

  // A second of a canvas, recorded by the browser.
  const webm = Buffer.from(
    await page.evaluate(async () => {
      const canvas = document.createElement("canvas");
      [canvas.width, canvas.height] = [160, 120];
      const paint = canvas.getContext("2d")!;
      const recorder = new MediaRecorder(canvas.captureStream(25), { mimeType: "video/webm" });
      const parts: Blob[] = [];
      recorder.ondataavailable = (e) => parts.push(e.data);
      const stopped = new Promise((resolve) => (recorder.onstop = resolve));
      recorder.start();
      for (let i = 0; i < 40; i++) {
        paint.fillStyle = "#e00000";
        paint.fillRect(0, 0, 160, 120);
        paint.fillStyle = "#fff";
        paint.fillRect(i * 3, 0, 4, 4);
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      recorder.stop();
      await stopped;
      return [...new Uint8Array(await new Blob(parts).arrayBuffer())];
    }),
  );
  await tool(page, /^Add video…/);
  await choose({ name: "red.webm", mimeType: "video/webm", buffer: webm });
  await dialog(page).getByRole("button", { name: "Center of this page" }).click();
  await expect(list.getByRole("listitem")).toHaveCount(6);

  await list.getByRole("button", { name: "Play red.webm from the list" }).click();
  await expect.poll(() => time(page, "video.media-element")).toBeGreaterThan(0.2);
  await page.keyboard.press("Escape");

  await list.getByRole("button", { name: "Options for red.webm" }).click();
  await dialog(page).getByRole("checkbox", { name: "Repeat continuously" }).check();
  await dialog(page).getByRole("button", { name: "Apply" }).click();

  const saved = await downloaded(page, () => page.keyboard.press("Control+s"));
  const { engine, clips } = clipsIn(saved.bytes);
  expect(clips.map((c) => c.title)).toEqual(["", "tone.wav", "web.mp4", "old.wmv", "bell.wav", "red.webm"]);
  const red = clips[5];
  expect(red.options).toMatchObject({ repeat: 0, controls: true });
  expect(Buffer.from(engine.mediaData(0, red.id, 0).bytes).equals(webm)).toBe(true);
  // Its poster is the video's own picture: red in the middle of the box, at the video's shape.
  expect((red.bounds[2] - red.bounds[0]) / (red.bounds[3] - red.bounds[1])).toBeCloseTo(4 / 3, 2);
  const doc = mupdf.Document.openDocument(saved.bytes, "application/pdf");
  const pixmap = doc.loadPage(0).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true);
  const at = (Math.round((red.bounds[1] + red.bounds[3]) / 2) * pixmap.getWidth() + Math.round((red.bounds[0] + red.bounds[2]) / 2)) * 3;
  const [r, g, b] = pixmap.getPixels().slice(at, at + 3);
  expect(r).toBeGreaterThan(180);
  expect(Math.max(g, b)).toBeLessThan(60);

  await list.getByRole("button", { name: "Delete bell.wav" }).click();
  await dialog(page).getByRole("button", { name: "Delete", exact: true }).click();
  await expect(list.getByRole("listitem")).toHaveCount(5);
  expect(errors).toEqual([]);
});

test("starts by itself only when asked to, stops when left, asks before fetching, and names Flash", async ({ page }) => {
  await open(page);
  await expect(page.getByRole("button", { name: "Play tone.wav" })).toBeVisible();
  await expect(page.getByText("Flash content. The file keeps it, but the program cannot play it.")).toBeVisible();
  await expect(page.locator("audio.media-element")).toHaveCount(0);

  await autoPlay(page);
  await expect.poll(() => time(page, "audio.media-element")).toBeGreaterThan(0.2);
  // Far enough that the first page is no longer near the screen.
  await page.locator(".viewer").evaluate((v) => (v.scrollTop = v.scrollHeight));
  await expect(page.locator("audio.media-element")).toHaveCount(0);
  await autoPlay(page);
  await page.locator(".viewer").evaluate((v) => (v.scrollTop = 0));
  await expect(page.getByRole("button", { name: "Play tone.wav" })).toBeVisible();
  await expect(page.locator("audio.media-element")).toHaveCount(0);

  const fetched: string[] = [];
  page.on("request", (request) => request.url().includes("example.invalid") && fetched.push(request.url()));
  await page.getByRole("button", { name: "Play web.mp4" }).click();
  await expect(dialog(page)).toContainText("https://example.invalid/web.mp4");
  await dialog(page).getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("button", { name: "Play web.mp4" })).toBeVisible();
  expect(fetched).toEqual([]);
});
