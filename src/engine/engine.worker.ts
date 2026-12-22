/// The engine in a Web Worker, so that parsing and rendering never block the
/// UI thread. The engine itself is in engine.ts.
import type * as MuPDF from "mupdf";
import { createEngine } from "./engine";
import type { RandomAccess } from "./revisions";
import type { EngineApi, EngineRequest, EngineResponse, RemoteFile, RenderResult } from "./types";

// Reading a file synchronously is allowed only in workers; TypeScript's page types leave it out.
declare const FileReaderSync: { new (): { readAsArrayBuffer(blob: Blob): ArrayBuffer } };

/** Files up to this size are read into memory whole; larger ones are read from disk as needed. */
const IN_MEMORY_LIMIT = 48 * 1024 * 1024;
/** How much of a large file is kept in memory, in the pieces it was read in. */
const KEPT = 64 << 20;

/**
 * A file of `size` bytes that `range` can read any part of, synchronously
 * as MuPDF needs (which only a worker may do). A small file is read whole.
 * MuPDF asks a large one for many small pieces; reading whole blocks and
 * keeping the most recent ones makes that cheap.
 */
function inBlocks(
  size: number,
  range: (from: number, to: number) => Uint8Array,
  /** Bytes read at a time. */
  BLOCK = 1 << 20,
  /**
   * For sources where each read is costly whatever its size: the most blocks
   * to read at once. Reading on from where the last read ended takes four
   * times as many blocks as that one did, up to this.
   */
  most = 1,
  /** Blocks already in hand. */
  blocks = new Map<number, Uint8Array>(),
  /** Bytes kept. */
  kept = KEPT,
): Uint8Array | RandomAccess {
  if (size <= IN_MEMORY_LIMIT) return range(0, size);
  const keep = (n: number, data: Uint8Array) => {
    blocks.delete(n);
    blocks.set(n, data);
    if (blocks.size > kept / BLOCK) blocks.delete(blocks.keys().next().value!);
  };
  /** The block after the last run read, and that run's length. */
  let [next, length] = [-1, 1];
  const block = (n: number) => {
    let data = blocks.get(n);
    if (!data) {
      length = n === next ? Math.min(most, length * 4) : 1;
      const run = range(n * BLOCK, Math.min(size, (n + length) * BLOCK));
      for (let i = length - 1; i > 0; i--) {
        if (i * BLOCK < run.length && !blocks.has(n + i)) keep(n + i, run.subarray(i * BLOCK, (i + 1) * BLOCK));
      }
      next = n + length;
      data = run.subarray(0, BLOCK);
    }
    keep(n, data);
    return data;
  };
  return {
    size,
    read(into, offset, length, position) {
      let done = 0;
      while (done < length && position + done < size) {
        const at = position + done;
        const data = block(Math.floor(at / BLOCK));
        const from = at % BLOCK;
        const n = Math.min(length - done, data.length - from);
        if (n <= 0) break;
        into.set(data.subarray(from, from + n), offset + done);
        done += n;
      }
      return done;
    },
  };
}

/** A file picked in the browser. */
function fromBlob(blob: Blob) {
  const reader = new FileReaderSync();
  return inBlocks(blob.size, (from, to) => new Uint8Array(reader.readAsArrayBuffer(blob.slice(from, to))));
}

/**
 * Each request to the desktop app costs a few milliseconds whatever its
 * size. So: small blocks, for the many scattered small reads MuPDF makes
 * finding its way around a file; more at once when reading on through a
 * picture; and less kept than for a browser's file, there being seven
 * engines.
 */
const REMOTE_BLOCK = 1 << 14;
const REMOTE_MOST = 64;
const REMOTE_KEPT = 24 << 20;
/** The most blocks asked for in one request by number. */
const REMOTE_LIST = 1500;
/** What has been read of the file being served, by its address less the query. */
let served: { address: string; blocks: Map<number, Uint8Array> } | undefined;

function get(url: string): Uint8Array {
  const request = new XMLHttpRequest();
  request.open("GET", url, false);
  request.responseType = "arraybuffer";
  request.send();
  if (request.status !== 200) throw new Error(`The file could not be read (${request.status})`);
  return new Uint8Array(request.response as ArrayBuffer);
}

/** A file the desktop app serves from disk. */
function fromRemote(file: RemoteFile) {
  const address = file.url.split("?")[0];
  const more = file.url.includes("?") ? "&" : "?";
  const blocks = new Map<number, Uint8Array>();
  if (served?.address === address && file.sameUntil) {
    for (const [n, data] of served.blocks) if ((n + 1) * REMOTE_BLOCK <= file.sameUntil) blocks.set(n, data);
  }
  // What another engine needed to open the file, this one will too: fetched in one go.
  const first = (file.first ?? []).filter((n) => !blocks.has(n) && (n + 1) * REMOTE_BLOCK <= file.size).slice(0, REMOTE_LIST);
  if (first.length && file.size > IN_MEMORY_LIMIT) {
    const all = get(`${file.url}${more}block=${REMOTE_BLOCK}&at=${first.join(",")}`);
    first.forEach((n, i) => blocks.set(n, all.subarray(i * REMOTE_BLOCK, (i + 1) * REMOTE_BLOCK)));
  }
  served = { address, blocks };
  const range = (from: number, to: number) => get(`${file.url}${more}from=${from}&to=${to}`);
  return inBlocks(file.size, range, REMOTE_BLOCK, REMOTE_MOST, blocks, REMOTE_KEPT);
}

const isRemote = (value: unknown): value is RemoteFile =>
  typeof value === "object" && value !== null && typeof (value as RemoteFile).url === "string";

// Loaded lazily (not as a static import) so the message handler below is
// installed before mupdf's top-level await on its WASM binary resolves.
const mupdfReady: Promise<typeof MuPDF> = import("mupdf");
let api: EngineApi | undefined;

const post = (self as unknown as Worker).postMessage.bind(self);

self.onmessage = async (event: MessageEvent<EngineRequest>) => {
  const { id, method, args } = event.data;
  let response: EngineResponse;
  const transfer: Transferable[] = [];
  try {
    api ??= createEngine(await mupdfReady);
    if (method === "open" || method === "rebase") {
      if (args[0] instanceof Blob) args[0] = fromBlob(args[0]);
      else if (isRemote(args[0])) args[0] = fromRemote(args[0]);
    }
    // Which blocks of a served file this engine has read: answered here, the engine knowing nothing of blocks.
    const result = method === "blocksRead" ? [...(served?.blocks.keys() ?? [])] : (api[method] as (...a: unknown[]) => unknown)(...args);
    if (method === "renderPage") {
      // Hand the picture over as a bitmap: drawing one costs the page's own
      // thread almost nothing, where copying raw pixels to a canvas does.
      const render = result as RenderResult;
      const image = new ImageData(new Uint8ClampedArray(render.pixels!), render.width, render.height);
      render.bitmap = await createImageBitmap(image);
      delete render.pixels;
      transfer.push(render.bitmap);
    }
    response = { id, ok: true, result };
  } catch (err) {
    response = { id, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  post(response, transfer);
};
