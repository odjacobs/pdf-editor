/// File open/save through the browser's File System Access API, which the
/// desktop shell's WebView2 also provides. Falls back to <input type=file>
/// and downloads where it is missing.

export interface OpenedFile {
  name: string;
  /** The file's contents, not yet read: a large file is never read into memory whole. */
  data: Blob;
  /** Present when we can write back to the same file. */
  handle?: FileSystemFileHandle;
}

/** Where a save goes: a file on disk, or the browser's download folder. */
export type SaveTarget = FileSystemFileHandle | "download";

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
export async function chooseSaveTarget(suggestedName: string): Promise<SaveTarget | null> {
  if (!fsAccess.showSaveFilePicker) return "download";
  try {
    return await fsAccess.showSaveFilePicker({ suggestedName, types: PDF_TYPES });
  } catch (err) {
    if (isAbort(err)) return null;
    throw err;
  }
}

/**
 * Get write permission for a file that was opened for reading. Must be called
 * directly from a user action (click or key press), before any slow work.
 */
export async function ensureWritable(handle: FileSystemFileHandle): Promise<boolean> {
  const request = (handle as PermissionHandle).requestPermission;
  return !request || (await request.call(handle, { mode: "readwrite" })) === "granted";
}

export async function writePdf(bytes: Uint8Array | Blob, name: string, target: SaveTarget): Promise<void> {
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

/**
 * Write a save from the engine. A small document comes whole. For a large
 * one the engine gives only what follows the original file's bytes: when
 * saving over that file (`inPlace`) just that part is written, and
 * otherwise the original bytes are copied from `original` ahead of it.
 * Resolves to the file as it now is on disk, or null for a download.
 */
export async function writeSave(
  save: { bytes?: Uint8Array; append?: { offset: number; tail: Uint8Array } },
  name: string,
  target: SaveTarget,
  original: Blob,
  inPlace: boolean,
): Promise<Blob | null> {
  const whole = () => {
    if (save.bytes) return new Blob([save.bytes as Uint8Array<ArrayBuffer>], { type: "application/pdf" });
    const { offset, tail } = save.append!;
    return new Blob([original.slice(0, offset), tail as Uint8Array<ArrayBuffer>], { type: "application/pdf" });
  };
  if (target === "download") {
    await writePdf(whole(), name, target);
    return null;
  }
  if (save.append && inPlace) {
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
