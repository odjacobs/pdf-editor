/// Picking many files to work through, or a folder of them, and writing the
/// results. The desktop app knows where each file is (src-tauri/src/batch.rs).
/// A browser can write over or beside a file only where it has the File
/// System Access API; with a plain file input the results are downloads.
import { isDesktop } from "./desktop";
import { ensureWritable, opened, pickFiles, readAll, writeInFolder, writePdf, type Folder, type NativeFile } from "./files";

export interface BatchFile {
  name: string;
  read(): Promise<Uint8Array>;
  /** Write over the file itself; absent where it can only be read. */
  over?(bytes: Uint8Array): Promise<void>;
  /** Write a new file next to it, never over another; resolves to the name used. */
  beside?(name: string, bytes: Uint8Array): Promise<string>;
  /** Ask for leave to write, where the system wants that; only straight after a click. */
  allowWriting?(): Promise<boolean>;
}

async function invoke<T>(command: string, args?: Record<string, unknown>) {
  const core = await import("@tauri-apps/api/core");
  return core.invoke<T>(command, args);
}

const isPdf = (name: string) => /\.pdf$/i.test(name);
const byName = <T extends { name: string }>(files: T[]) => files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
const isAbort = (err: unknown) => err instanceof DOMException && err.name === "AbortError";

const native = (file: NativeFile): BatchFile => ({
  name: file.name,
  read: async () => readAll((await opened(file)).data),
  over: (bytes) => writePdf(bytes, file.name, file),
  beside: async (name, bytes) => writeInFolder(await invoke<NativeFile>("parent_folder", { id: file.id }), name, bytes),
});

const readOnly = (file: File): BatchFile => ({ name: file.name, read: async () => new Uint8Array(await file.arrayBuffer()) });

const handled = (handle: FileSystemFileHandle, folder?: Folder): BatchFile => ({
  name: handle.name,
  read: async () => new Uint8Array(await (await handle.getFile()).arrayBuffer()),
  over: (bytes) => writePdf(bytes, handle.name, handle),
  beside: folder && ((name, bytes) => writeInFolder(folder, name, bytes)),
  allowWriting: () => ensureWritable(handle),
});

// These parts of the File System Access API are not in TypeScript's DOM lib.
const pickers = () =>
  window as unknown as {
    showOpenFilePicker?: (options: object) => Promise<FileSystemFileHandle[]>;
    showDirectoryPicker?: (options: object) => Promise<FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> }>;
  };

/** Ask for any number of PDFs. Empty when the user backs out. */
export async function pickBatchFiles(): Promise<BatchFile[]> {
  if (isDesktop) return (await invoke<NativeFile[]>("pick_pdfs")).map(native);
  const pick = pickers().showOpenFilePicker;
  if (pick) {
    try {
      const handles = await pick({ multiple: true, types: [{ description: "PDF documents", accept: { "application/pdf": [".pdf"] } }] });
      return handles.map((handle) => handled(handle));
    } catch (err) {
      if (isAbort(err)) return [];
      throw err;
    }
  }
  return (await pickFiles("application/pdf,.pdf")).map(readOnly);
}

/** Ask for a folder and give the PDFs directly in it (not in folders inside it), by name. Null when the user backs out. */
export async function pickBatchFolder(): Promise<{ name: string; files: BatchFile[] } | null> {
  if (isDesktop) {
    const folder = await invoke<NativeFile | null>("pick_folder");
    return folder && { name: folder.name, files: byName((await invoke<NativeFile[]>("list_pdfs", { id: folder.id })).map(native)) };
  }
  const pick = pickers().showDirectoryPicker;
  if (pick) {
    try {
      const folder = await pick({ mode: "readwrite" });
      const files: BatchFile[] = [];
      for await (const entry of folder.values()) if (entry.kind === "file" && isPdf(entry.name)) files.push(handled(entry as FileSystemFileHandle, folder));
      return { name: folder.name, files: byName(files) };
    } catch (err) {
      if (isAbort(err)) return null;
      throw err;
    }
  }
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.webkitdirectory = true;
    input.onchange = () => {
      const all = [...(input.files ?? [])];
      const top = all.filter((file) => isPdf(file.name) && file.webkitRelativePath.split("/").length <= 2);
      resolve({ name: all[0]?.webkitRelativePath.split("/")[0] ?? "folder", files: byName(top).map(readOnly) });
    };
    input.oncancel = () => resolve(null);
    input.click();
  });
}
