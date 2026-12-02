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

/**
 * The text on the clipboard. On the desktop it is read natively: the web
 * API there puts a permission prompt in the way.
 */
export async function readClipboardText(): Promise<string> {
  if (!isDesktop) return navigator.clipboard.readText();
  const { readText } = await import("@tauri-apps/plugin-clipboard-manager");
  return readText();
}
