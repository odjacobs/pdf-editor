/// Opening and saving files. The desktop app does it through its own native
/// code (src-tauri/src/files.rs), which can add to the end of a large file
/// without rewriting it. A browser uses the File System Access API, falling
/// back to <input type=file> and downloads where that is missing.
import type { RemoteFile } from "../engine/types";
import { isDesktop } from "./desktop";

/**
 * A file on disk, held by the desktop app's native code, which saves to it.
 * `id` stands for its path, which the page never sees.
 */
export interface NativeFile {
  id: number;
  name: string;
}

/** A file's contents, not yet read: a large file is never read into memory whole. */
export type FileData = Blob | RemoteFile;
/** A file on disk that can be written back to. */
export type FileHandle = FileSystemFileHandle | NativeFile;

export interface OpenedFile {
  name: string;
  data: FileData;
  /** Present when we can write back to the same file. */
  handle?: FileHandle;
  /** For a document that came out of another one, such as a file of a portfolio: Save puts it back there. */
  back?: SaveBack;
}

/** The way a document goes back to where it came from. */
export interface SaveBack {
  /** Why it can no longer go back, in words for the user; null when it can. */
  gone(): Promise<string | null>;
  /** Put these bytes back. Resolves to a line telling the user what is left to do. */
  put(bytes: Uint8Array): Promise<string>;
}

/** Where a save goes: a file on disk, or the browser's download folder. */
export type SaveTarget = FileHandle | "download";

const isNative = (file: SaveTarget): file is NativeFile => typeof file === "object" && "id" in file;

async function invoke<T>(command: string, args?: Record<string, unknown> | Uint8Array, headers?: Record<string, string>) {
  const core = await import("@tauri-apps/api/core");
  return core.invoke<T>(command, args, headers && { headers });
}

let reads = 0;
/** A native file's contents as they are on disk now: the shell serves any part of them. */
async function contents(file: NativeFile, sameUntil?: number): Promise<FileData> {
  const size = await invoke<number>("file_size", { id: file.id });
  // The shell's own addresses are spelled differently from one system to the next; it knows how.
  const { convertFileSrc } = await import("@tauri-apps/api/core");
  // A new address each time, so that nothing read before a save is served after it.
  return { url: `${convertFileSrc(String(file.id), "pdffile")}?v=${++reads}`, size, sameUntil };
}

export const opened = async (file: NativeFile): Promise<OpenedFile> => ({ name: file.name, data: await contents(file), handle: file });

/**
 * Call `handler` when the user drops a PDF on the desktop app's window,
 * with where it was dropped in the page's own coordinates. The shell hears
 * of such drops in place of the page; in a browser the page's own drop
 * events do the job, and this does nothing. Returns a function that stops it.
 */
export function onFileDropped(handler: (file: OpenedFile, at: { x: number; y: number }) => void): () => void {
  if (!isDesktop) return () => {};
  let stopped = false;
  let stop: (() => void) | undefined;
  import("@tauri-apps/api/event")
    .then(({ listen }) =>
      listen<NativeFile & { x: number; y: number }>("pdf-dropped", async ({ payload }) => {
        const { x, y, ...file } = payload;
        // The shell reports the place in device pixels.
        handler(await opened(file), { x: x / window.devicePixelRatio, y: y / window.devicePixelRatio });
      }),
    )
    .then((off) => {
      if (stopped) off();
      else stop = off;
    })
    .catch((err) => console.error("Could not listen for dropped files", err));
  return () => {
    stopped = true;
    stop?.();
  };
}

/** All of a file's bytes. */
export async function readAll(data: FileData): Promise<Uint8Array> {
  if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
  const response = await fetch(data.url);
  if (!response.ok) throw new Error("The program cannot read the file");
  return new Uint8Array(await response.arrayBuffer());
}

/** Open a file by its path, with no dialog. Only a development build of the desktop app allows it, for tests. */
export async function openPath(path: string): Promise<OpenedFile> {
  return opened(await invoke<NativeFile>("open_path", { path }));
}

const PDF_TYPES = [{ description: "PDF documents", accept: { "application/pdf": [".pdf"] } }];

// These parts of the File System Access API are not in TypeScript's DOM lib.
const fsAccess = window as unknown as {
  showOpenFilePicker?: (options: object) => Promise<FileSystemFileHandle[]>;
  showSaveFilePicker?: (options: object) => Promise<FileSystemFileHandle>;
};
type PermissionHandle = FileSystemFileHandle & {
  requestPermission?: (options: { mode: "readwrite" }) => Promise<PermissionState>;
};

function isAbort(err: unknown) {
  return err instanceof DOMException && err.name === "AbortError";
}

export function readFile(file: File, handle?: FileSystemFileHandle): OpenedFile {
  return { name: file.name, data: file, handle };
}

export async function pickPdf(): Promise<OpenedFile | null> {
  if (isDesktop) {
    const picked = await invoke<NativeFile | null>("pick_pdf");
    return picked && opened(picked);
  }
  if (fsAccess.showOpenFilePicker) {
    try {
      const [handle] = await fsAccess.showOpenFilePicker({ types: PDF_TYPES });
      return readFile(await handle.getFile(), handle);
    } catch (err) {
      if (isAbort(err)) return null;
      throw err;
    }
  }
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "application/pdf,.pdf";
    input.onchange = () => {
      const file = input.files?.[0];
      resolve(file ? readFile(file) : null);
    };
    input.oncancel = () => resolve(null);
    input.click();
  });
}

/** Ask where to save. Resolves to null if the user cancels. */
/** Where the next save goes, given ahead by a test of the desktop app in place of the system dialog. */
let chosenAhead: NativeFile | undefined;

/** Make the next save go to the file at `path` without asking. Only a development build of the desktop app allows it, for tests. */
/**
 * Ask for any one file, to read: something to attach, or comments to bring in.
 * The page's own file chooser does this the same way in a browser and in the desktop window.
 */
export function pickAnyFile(accept = ""): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.onchange = () => resolve(input.files?.[0] ?? null);
    input.oncancel = () => resolve(null);
    input.click();
  });
}

/** Ask for any number of files, to read: pictures to make pages of. They come in the order the system gives them, which is by name. */
export function pickFiles(accept = ""): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.multiple = true;
    input.onchange = () => resolve([...(input.files ?? [])]);
    input.oncancel = () => resolve([]);
    input.click();
  });
}

/** Somewhere to put several new files: a folder on disk, or the browser's downloads. */
export type Folder = FileSystemDirectoryHandle | NativeFile | "downloads";

let folderAhead: NativeFile | undefined;
/** Make the next folder asked for the one at `path`, without asking. Only a development build of the desktop app allows it, for tests. */
export async function folderNextTo(path: string): Promise<void> {
  folderAhead = await invoke<NativeFile>("open_path", { path });
}

/** Ask for a folder to save several files into. Null when the user backs out. */
export async function chooseFolder(): Promise<Folder | null> {
  if (isDesktop) {
    if (folderAhead) {
      const ahead = folderAhead;
      folderAhead = undefined;
      return ahead;
    }
    return invoke<NativeFile | null>("pick_folder");
  }
  const pick = (window as unknown as { showDirectoryPicker?: (options: { mode: "readwrite" }) => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker;
  if (!pick) return "downloads";
  try {
    return await pick({ mode: "readwrite" });
  } catch (err) {
    if (isAbort(err)) return null;
    throw err;
  }
}

/** Where a folder is, as the user would recognise it. */
export const folderName = (folder: Folder) => (folder === "downloads" ? "the downloads folder" : folder.name);

/**
 * Write a new file into a folder, or into the folders `under` it, which are
 * made where they are not there yet. Nothing is written over: a name already
 * taken gets a number after it. Resolves to the name used. Downloads have no
 * folders: there the file goes beside the others.
 */
export async function writeInFolder(folder: Folder, name: string, bytes: Uint8Array, under: string[] = []): Promise<string> {
  if (folder === "downloads") {
    await writePdf(bytes, name, "download");
    return name;
  }
  if ("id" in folder) {
    const headers: Record<string, string> = { dest: String(folder.id), name: encodeURIComponent(name) };
    if (under.length) headers.under = under.map(encodeURIComponent).join("/");
    return invoke<string>("save_in_folder", bytes, headers);
  }
  for (const part of under) folder = await folder.getDirectoryHandle(part, { create: true });
  const dot = name.lastIndexOf(".");
  const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let attempt = 1; attempt < 1000; attempt++) {
    const candidate = attempt === 1 ? name : `${stem} (${attempt})${extension}`;
    const taken = await folder.getFileHandle(candidate).then(
      () => true,
      () => false,
    );
    if (taken) continue;
    const writable = await (await folder.getFileHandle(candidate, { create: true })).createWritable();
    await writable.write(bytes as Uint8Array<ArrayBuffer>);
    await writable.close();
    return candidate;
  }
  throw new Error("The folder already has too many files with that name");
}

export async function saveNextTo(path: string): Promise<void> {
  chosenAhead = await invoke<NativeFile>("open_path", { path });
}

/** Ask where to save. `anyType` is for a file that is not a PDF, such as an attachment. */
export async function chooseSaveTarget(suggestedName: string, anyType = false): Promise<SaveTarget | null> {
  if (isDesktop) {
    if (chosenAhead) {
      const ahead = chosenAhead;
      chosenAhead = undefined;
      return ahead;
    }
    return invoke<NativeFile | null>("pick_save", { suggested: suggestedName, anyType });
  }
  if (!fsAccess.showSaveFilePicker) return "download";
  try {
    return await fsAccess.showSaveFilePicker(anyType ? { suggestedName } : { suggestedName, types: PDF_TYPES });
  } catch (err) {
    if (isAbort(err)) return null;
    throw err;
  }
}

/**
 * Get write permission for a file that was opened for reading. Must be called
 * directly from a user action (click or key press), before any slow work.
 */
export async function ensureWritable(handle: FileHandle): Promise<boolean> {
  if (isNative(handle)) return true;
  const request = (handle as PermissionHandle).requestPermission;
  return !request || (await request.call(handle, { mode: "readwrite" })) === "granted";
}

export async function writePdf(bytes: Uint8Array | Blob, name: string, target: SaveTarget): Promise<void> {
  if (target !== "download" && isNative(target)) {
    const whole = bytes instanceof Blob ? new Uint8Array(await bytes.arrayBuffer()) : bytes;
    await invoke<number>("save_whole", whole, { dest: String(target.id) });
    return;
  }
  const data = bytes instanceof Blob ? bytes : new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "application/pdf" });
  if (target !== "download") {
    const writable = await target.createWritable();
    await writable.write(data);
    await writable.close();
    return;
  }
  const url = URL.createObjectURL(data);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** A save from the engine as one whole file in memory: for a document not opened by the desktop app. */
export function savedWhole(save: { bytes?: Uint8Array; append?: { offset: number; tail: Uint8Array } }, original: Blob): Blob {
  if (save.bytes) return new Blob([save.bytes as Uint8Array<ArrayBuffer>], { type: "application/pdf" });
  const { offset, tail } = save.append!;
  return new Blob([original.slice(0, offset), tail as Uint8Array<ArrayBuffer>], { type: "application/pdf" });
}

/**
 * Write a save from the engine. A small document comes whole. For a large
 * one the engine gives only what follows the original file's bytes: when
 * saving over the file it was opened from (`from`) just that part is
 * written, and otherwise the original bytes are copied ahead of it.
 * Resolves to the file as it now is on disk, or null for a download.
 */
export async function writeSave(
  save: { bytes?: Uint8Array; append?: { offset: number; tail: Uint8Array } },
  name: string,
  target: SaveTarget,
  original: FileData,
  from?: FileHandle,
): Promise<FileData | null> {
  if (target !== "download" && isNative(target)) {
    const dest = String(target.id);
    let sameUntil: number | undefined;
    if (save.bytes) {
      await invoke("save_whole", save.bytes, { dest });
    } else if (from && isNative(from)) {
      // Native code adds to the file in place when it is the one being saved over, and copies it first when not.
      const { offset, tail } = save.append!;
      await invoke("save_append", tail, { dest, source: String(from.id), offset: String(offset) });
      if (from.id === target.id) sameUntil = offset;
    } else {
      // Opened without a path (dropped onto the window): the original bytes have to pass through the page.
      const { offset, tail } = save.append!;
      const start = (await readAll(original)).subarray(0, offset);
      const all = new Uint8Array(start.length + tail.length);
      all.set(start);
      all.set(tail, start.length);
      await invoke("save_whole", all, { dest });
    }
    return contents(target, sameUntil);
  }
  if (!(original instanceof Blob)) throw new Error("Only the desktop program can save a file that it opened");
  const whole = () => savedWhole(save, original);
  if (target === "download") {
    await writePdf(whole(), name, target);
    return null;
  }
  if (save.append && target === from) {
    const { offset, tail } = save.append;
    const writable = await target.createWritable({ keepExistingData: true });
    await writable.write({ type: "write", position: offset, data: tail as Uint8Array<ArrayBuffer> });
    await writable.truncate(offset + tail.length);
    await writable.close();
  } else {
    await writePdf(whole(), name, target);
  }
  return target.getFile();
}
