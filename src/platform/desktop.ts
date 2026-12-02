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
