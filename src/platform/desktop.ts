/// Integration with the Tauri desktop shell. Everything here is a no-op when
/// the app runs in an ordinary browser.

export const isDesktop = "__TAURI_INTERNALS__" in window;

/**
 * Ask before the desktop window closes. `mayClose` resolves to false to keep
 * the window open. Returns a function that removes the hook.
 */
export function guardWindowClose(mayClose: () => Promise<boolean>): () => void {
  if (!isDesktop) return () => {};
  let removed = false;
  let unlisten: (() => void) | undefined;
  import("@tauri-apps/api/window")
    .then(({ getCurrentWindow }) =>
      getCurrentWindow().onCloseRequested(async (event) => {
        if (!(await mayClose())) event.preventDefault();
      }),
    )
    .then((off) => {
      if (removed) off();
      else unlisten = off;
    })
    .catch((err) => console.error("Could not install the window close guard", err));
  return () => {
    removed = true;
    unlisten?.();
  };
}

/** A font to try for characters of some script: a file in the system's font folder. */
interface FontChoice {
  file: string;
  /** Face within a font collection (.ttc). */
  index: number;
}

/** Windows fonts that cover each script the standard fonts do not, best first. */
const SCRIPT_FONTS: { test: RegExp; fonts: FontChoice[] }[] = [
  { test: /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/, fonts: [{ file: "malgun.ttf", index: 0 }] },
  {
    test: /[\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f]/,
    fonts: [
      { file: "YuGothR.ttc", index: 0 },
      { file: "msgothic.ttc", index: 0 },
      { file: "meiryo.ttc", index: 0 },
    ],
  },
  {
    test: /[\u2e80-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/,
    fonts: [
      { file: "msyh.ttc", index: 0 },
      { file: "simsun.ttc", index: 0 },
      { file: "msjh.ttc", index: 0 },
      { file: "YuGothR.ttc", index: 0 },
      { file: "malgun.ttf", index: 0 },
    ],
  },
];

/** The kinds of address a link in a document may open: web pages and mail. Anything else (programs, files, scripts) is refused. */
export const canOpen = (address: string) => /^(https?:\/\/|mailto:)/i.test(address.trim());

/** Open a web or mail address in the user's browser or mail program. The caller asks the user first. */
export async function openExternal(address: string): Promise<void> {
  const url = address.trim();
  if (!canOpen(url)) throw new Error("This kind of link cannot be opened");
  if (isDesktop) {
    const { invoke } = await import("@tauri-apps/api/core");
    return void (await invoke("plugin:opener|open_url", { url }));
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

/**
 * Give the whole screen to the app, or take it back. The desktop app asks
 * its window; a browser tab asks the browser, which may refuse outside a
 * key press or click.
 */
export async function showFullScreen(on: boolean): Promise<void> {
  if (isDesktop) {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    return getCurrentWindow().setFullscreen(on);
  }
  if (on) await document.documentElement.requestFullscreen();
  else if (document.fullscreenElement) await document.exitFullscreen();
}

/** Call `left` when a browser tab's full screen ends by the browser's own means. Returns a function that stops it. */
export function onFullScreenLeft(left: () => void): () => void {
  if (isDesktop) return () => {};
  const changed = () => {
    if (!document.fullscreenElement) left();
  };
  document.addEventListener("fullscreenchange", changed);
  return () => document.removeEventListener("fullscreenchange", changed);
}

export interface SystemFont extends FontChoice {
  bytes: Uint8Array;
}

/**
 * Find an installed font that can draw the given characters, for scripts
 * this app knows how to set (Chinese, Japanese, Korean). Returns null when
 * there is none, or when not running as the desktop app.
 */
export async function findSystemFont(chars: string, skip: string[]): Promise<SystemFont | null> {
  if (!isDesktop) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  for (const { test, fonts } of SCRIPT_FONTS) {
    if (!test.test(chars)) continue;
    for (const choice of fonts) {
      if (skip.includes(choice.file)) continue;
      try {
        const data = await invoke<ArrayBuffer>("system_font", { name: choice.file });
        return { ...choice, bytes: new Uint8Array(data) };
      } catch {
        // Not installed; try the next one.
      }
    }
  }
  return null;
}

/** What the clipboard holds that the app can paste: text, or else a picture. */
export type ClipboardContent = { text: string } | { image: Blob } | null;

/**
 * Read the clipboard for Edit > Paste. On the desktop it is read natively:
 * the web API there puts a permission prompt in the way. Text wins when the
 * clipboard offers both, as it does for cells copied from a spreadsheet.
 */
export async function readClipboard(): Promise<ClipboardContent> {
  if (!isDesktop) {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      if (item.types.includes("text/plain")) {
        const text = await (await item.getType("text/plain")).text();
        if (text.trim()) return { text };
      }
    }
    for (const item of items) {
      const type = item.types.find((t) => t.startsWith("image/"));
      if (type) return { image: await item.getType(type) };
    }
    return null;
  }
  const clipboard = await import("@tauri-apps/plugin-clipboard-manager");
  // Each read fails when the clipboard holds nothing of that kind.
  const text = await clipboard.readText().catch(() => "");
  if (text.trim()) return { text };
  try {
    const picture = await clipboard.readImage();
    const [{ width, height }, rgba] = await Promise.all([picture.size(), picture.rgba()]);
    // The clipboard gives bare pixels; a canvas turns them into a PNG.
    const canvas = document.createElement("canvas");
    [canvas.width, canvas.height] = [width, height];
    canvas.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
    const image = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    return image && { image };
  } catch {
    return null;
  }
}
