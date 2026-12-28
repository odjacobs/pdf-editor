/// What playing a document's clips needs from outside the page: handing one to
/// the system's own player, and reading a clip that the document keeps in a
/// file beside itself. A browser can do neither, so it downloads instead.
import { isDesktop } from "./desktop";
import { writePdf, type FileHandle } from "./files";

/** Whether clips can be opened in another program, rather than only saved. */
export const hasSystemPlayer = isDesktop;

/**
 * Open a clip with whatever program the system uses for its kind; in a
 * browser, download it. `name` must already be safe (safeClipName); the
 * desktop app refuses any ending that is not audio or video.
 */
export async function openClipInSystem(bytes: Uint8Array, name: string, type: string): Promise<void> {
  if (isDesktop) {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("open_clip", bytes, { headers: { name: encodeURIComponent(name) } });
    return;
  }
  await writePdf(new Blob([bytes as Uint8Array<ArrayBuffer>], { type }), name, "download");
}

/** A document opened by the desktop app has a place on disk, and so things beside it. */
const native = (handle?: FileHandle) => (isDesktop && handle && "id" in handle ? handle : null);

export const canReadBeside = (handle?: FileHandle) => native(handle) !== null;

/**
 * The bytes of an audio or video file named relative to the document. The
 * desktop app reads only within the document's own folder.
 */
export async function readBeside(handle: FileHandle | undefined, path: string): Promise<Uint8Array> {
  const file = native(handle);
  if (!file) throw new Error("The program cannot read a file next to the document from here");
  const { invoke } = await import("@tauri-apps/api/core");
  return new Uint8Array(await invoke<ArrayBuffer>("read_beside", { id: file.id, path }));
}
