/// File open/save through the browser's File System Access API, which the
/// desktop shell's WebView2 also provides. Falls back to <input type=file>
/// and downloads where it is missing.

export interface OpenedFile {
  name: string;
  bytes: Uint8Array;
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

export async function readFile(file: File, handle?: FileSystemFileHandle): Promise<OpenedFile> {
  return { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()), handle };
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
  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "application/pdf,.pdf";
    input.onchange = () => {
      const file = input.files?.[0];
      if (file) readFile(file).then(resolve, reject);
      else resolve(null);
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

export async function writePdf(bytes: Uint8Array, name: string, target: SaveTarget): Promise<void> {
  const data = bytes as Uint8Array<ArrayBuffer>;
  if (target !== "download") {
    const writable = await target.createWritable();
    await writable.write(data);
    await writable.close();
    return;
  }
  const url = URL.createObjectURL(new Blob([data], { type: "application/pdf" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
