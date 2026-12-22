/// The recent files list. The desktop app keeps it itself, in native code
/// (src-tauri/src/recent.rs). A browser keeps the file handles it was given in
/// IndexedDB; one without the File System Access API has none to keep.
import { isDesktop } from "./desktop";
import { opened, readFile, type NativeFile, type OpenedFile } from "./files";

export interface RecentFile {
  name: string;
  /** The containing folder, for display; empty in a browser. */
  folder: string;
  exists: boolean;
  /** How to name the file to the other functions here. On the desktop it is a place in the list, good until the list changes. */
  key: number | string;
}

const LIMIT = 12;
const DATABASE = "pdf-editor";
const STORE = "recent";
/** The whole list is one record. */
const RECORD = "list";

interface Kept {
  key: number;
  handle: FileSystemFileHandle;
  /** Set when the file was not there the last time it was asked for. */
  gone?: boolean;
}

// Not in TypeScript's DOM lib.
type ReadableHandle = FileSystemFileHandle & {
  queryPermission?: (options: { mode: "read" }) => Promise<PermissionState>;
  requestPermission?: (options: { mode: "read" }) => Promise<PermissionState>;
};

async function invoke<T>(command: string, args?: Record<string, unknown>) {
  const core = await import("@tauri-apps/api/core");
  return core.invoke<T>(command, args);
}

function done<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore<T>(mode: IDBTransactionMode, use: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const open = indexedDB.open(DATABASE, 1);
  open.onupgradeneeded = () => void open.result.createObjectStore(STORE);
  const database = await done(open);
  try {
    const transaction = database.transaction(STORE, mode);
    const committed = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
    });
    const [result] = await Promise.all([done(use(transaction.objectStore(STORE))), committed]);
    return result;
  } finally {
    database.close();
  }
}

/** The list as last read, so that opening can ask permission without waiting for the database first. */
let known: Kept[] = [];

async function load(): Promise<Kept[]> {
  if (typeof indexedDB === "undefined") return [];
  known = (await withStore<Kept[] | undefined>("readonly", (store) => store.get(RECORD))) ?? [];
  return known;
}

let queue: Promise<unknown> = Promise.resolve();
/** Read the list, change it and write it back, one change at a time. */
function change(edit: (list: Kept[]) => Kept[] | Promise<Kept[]>): Promise<void> {
  const next = queue.then(async () => {
    if (typeof indexedDB === "undefined") return;
    const list = await edit(await load());
    await withStore("readwrite", (store) => store.put(list, RECORD));
    known = list;
  });
  queue = next.catch(() => {});
  return next;
}

/** Put a file at the head of the list. It keeps its key if it was already there. */
function remember(handle: FileSystemFileHandle): Promise<void> {
  return change(async (list) => {
    const same = await Promise.all(list.map((entry) => entry.handle.isSameEntry(handle)));
    const key = list.find((_, i) => same[i])?.key ?? Math.max(0, ...list.map((entry) => entry.key)) + 1;
    return [{ key, handle }, ...list.filter((_, i) => !same[i])].slice(0, LIMIT);
  });
}

/** The list, newest first. */
export async function listRecent(): Promise<RecentFile[]> {
  if (isDesktop) {
    const list = await invoke<Omit<RecentFile, "key">[]>("recent_files");
    return list.map((file, key) => ({ ...file, key }));
  }
  try {
    await queue;
    return (await load()).map(({ key, handle, gone }) => ({ name: handle.name, folder: "", exists: !gone, key }));
  } catch (err) {
    // Storage can be refused, as in some private windows.
    console.warn("Could not read the recent files", err);
    return [];
  }
}

/**
 * Open a file from the list, or resolve to null if the user refuses to let it
 * be read. In a browser this may ask permission, so it must be called directly
 * from a click or key press.
 */
export async function openRecent(key: number | string): Promise<OpenedFile | null> {
  if (isDesktop) return opened(await invoke<NativeFile>("open_recent", { index: Number(key) }));
  const find = (list: Kept[]) => list.find((entry) => entry.key === Number(key));
  const entry = find(known) ?? find(await load());
  if (!entry) throw new Error("That file is no longer in the list");
  const handle = entry.handle as ReadableHandle;
  const read = { mode: "read" } as const;
  if (handle.queryPermission && (await handle.queryPermission(read)) !== "granted") {
    if ((await handle.requestPermission?.(read)) !== "granted") return null;
  }
  let file: File;
  try {
    file = await handle.getFile();
  } catch (err) {
    if (!(err instanceof DOMException && err.name === "NotFoundError")) throw err;
    await change((list) => list.map((other) => (other.key === entry.key ? { ...other, gone: true } : other)));
    throw new Error(`${handle.name} no longer exists`);
  }
  // The file is in hand: failing to reorder the list must not lose it.
  await remember(handle).catch((err) => console.warn("Could not update the recent files", err));
  return readFile(file, handle);
}

/** Take one file off the list. */
export async function forgetRecent(key: number | string): Promise<void> {
  if (isDesktop) return invoke("forget_recent", { index: Number(key) });
  await change((list) => list.filter((entry) => entry.key !== Number(key)));
}

export async function clearRecent(): Promise<void> {
  if (isDesktop) return invoke("clear_recent");
  await change(() => []);
}

/**
 * Remember a file the browser opened or saved, if it came with a handle. The
 * desktop app's native code notes its own files. Never fails: a file that
 * cannot be remembered is still open.
 */
export async function noteOpened(file: OpenedFile): Promise<void> {
  const handle = file.handle;
  if (isDesktop || !handle || !("getFile" in handle)) return;
  await remember(handle).catch((err) => console.warn("Could not remember the file", err));
}
