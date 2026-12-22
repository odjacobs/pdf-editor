import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearRecent, forgetRecent, listRecent, noteOpened, openRecent } from "../src/platform/recent";

// Both modules look at `window` as soon as they load.
vi.mock("../src/platform/desktop", () => ({ isDesktop: false }));
vi.mock("../src/platform/files", () => ({
  opened: undefined,
  readFile: (file: File, handle?: unknown) => ({ name: file.name, data: file, handle }),
}));

/** As much of IndexedDB as the list uses, holding records as they are given. */
function fakeIndexedDB() {
  const records = new Map<string, unknown>();
  let made = false;
  const request = <T>(result: () => T, after?: () => void) => {
    const r = {} as { result: T; onsuccess?: () => void; onupgradeneeded?: () => void };
    queueMicrotask(() => {
      r.result = result();
      if (!made) r.onupgradeneeded?.();
      r.onsuccess?.();
      after?.();
    });
    return r;
  };
  const database = {
    createObjectStore: () => void (made = true),
    close: () => {},
    transaction: () => {
      const transaction = {} as { oncomplete?: () => void; objectStore: () => object };
      const complete = () => queueMicrotask(() => transaction.oncomplete?.());
      transaction.objectStore = () => ({
        get: (key: string) => request(() => records.get(key), complete),
        put: (value: unknown, key: string) => request(() => void records.set(key, value), complete),
      });
      return transaction;
    },
  };
  return { open: () => request(() => database) };
}

function handle(name: string, options: { missing?: boolean; permission?: PermissionState; answer?: PermissionState } = {}) {
  const self = {
    name,
    isSameEntry: async (other: { name: string }) => other.name === name,
    queryPermission: async () => options.permission ?? "granted",
    requestPermission: vi.fn(async () => options.answer ?? "granted"),
    getFile: async () => {
      if (options.missing) throw new DOMException("gone", "NotFoundError");
      return { name } as File;
    },
  };
  return self as typeof self & FileSystemFileHandle;
}

const note = (h: FileSystemFileHandle) => noteOpened({ name: h.name, data: new Blob(), handle: h });
const names = async () => (await listRecent()).map((file) => file.name);
const keyOf = async (name: string) => (await listRecent()).find((file) => file.name === name)!.key;

describe("recent files in a browser", () => {
  beforeEach(() => {
    vi.stubGlobal("indexedDB", fakeIndexedDB());
  });

  it("keeps the newest first, without repeats, up to twelve", async () => {
    for (let i = 0; i < 15; i++) await note(handle(`${i}.pdf`));
    expect(await names()).toHaveLength(12);
    const key = await keyOf("10.pdf");
    await note(handle("10.pdf"));
    expect((await names()).slice(0, 2)).toEqual(["10.pdf", "14.pdf"]);
    expect(await keyOf("10.pdf")).toBe(key);
    expect(new Set((await listRecent()).map((file) => file.key)).size).toBe(12);
  });

  it("does not lose files noted at the same time", async () => {
    await Promise.all(["a", "b", "c"].map((name) => note(handle(name))));
    expect(await names()).toEqual(["c", "b", "a"]);
  });

  it("ignores a file with no handle", async () => {
    await noteOpened({ name: "a.pdf", data: new Blob() });
    expect(await names()).toEqual([]);
  });

  it("opens a file, asking permission when needed, and moves it to the top", async () => {
    const a = handle("a.pdf", { permission: "prompt" });
    await note(a);
    await note(handle("b.pdf"));
    const file = await openRecent(await keyOf("a.pdf"));
    expect(file?.name).toBe("a.pdf");
    expect(a.requestPermission).toHaveBeenCalledWith({ mode: "read" });
    expect(await names()).toEqual(["a.pdf", "b.pdf"]);
  });

  it("resolves to null when permission is refused", async () => {
    await note(handle("a.pdf", { permission: "prompt", answer: "denied" }));
    await note(handle("b.pdf"));
    expect(await openRecent(await keyOf("a.pdf"))).toBeNull();
    expect(await names()).toEqual(["b.pdf", "a.pdf"]);
  });

  it("marks a file that has gone", async () => {
    await note(handle("a.pdf", { missing: true }));
    await expect(openRecent(await keyOf("a.pdf"))).rejects.toThrow("no longer exists");
    expect(await listRecent()).toMatchObject([{ name: "a.pdf", folder: "", exists: false }]);
  });

  it("forgets one file or all of them", async () => {
    await note(handle("a.pdf"));
    await note(handle("b.pdf"));
    await forgetRecent(await keyOf("a.pdf"));
    expect(await names()).toEqual(["b.pdf"]);
    await clearRecent();
    expect(await names()).toEqual([]);
  });
});
