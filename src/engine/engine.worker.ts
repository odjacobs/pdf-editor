/// The engine in a Web Worker, so that parsing and rendering never block the
/// UI thread. The engine itself is in engine.ts.
import type * as MuPDF from "mupdf";
import { createEngine } from "./engine";
import type { RandomAccess } from "./revisions";
import type { EngineApi, EngineRequest, EngineResponse, RenderResult } from "./types";

// Reading a file synchronously is allowed only in workers; TypeScript's page types leave it out.
declare const FileReaderSync: { new (): { readAsArrayBuffer(blob: Blob): ArrayBuffer } };

/** Files up to this size are read into memory whole; larger ones are read from disk as needed. */
const IN_MEMORY_LIMIT = 48 * 1024 * 1024;
const BLOCK = 1 << 20;
const BLOCKS_KEPT = 32;

/** Read a file picked in the browser. Only a worker may read one synchronously, as MuPDF needs. */
function fromBlob(blob: Blob): Uint8Array | RandomAccess {
  const reader = new FileReaderSync();
  if (blob.size <= IN_MEMORY_LIMIT) return new Uint8Array(reader.readAsArrayBuffer(blob));
  // MuPDF asks for many small pieces; reading whole blocks and keeping the
  // most recent ones makes that cheap.
  const blocks = new Map<number, Uint8Array>();
  const block = (n: number) => {
    let data = blocks.get(n);
    if (data) blocks.delete(n);
    else data = new Uint8Array(reader.readAsArrayBuffer(blob.slice(n * BLOCK, (n + 1) * BLOCK)));
    blocks.set(n, data);
    if (blocks.size > BLOCKS_KEPT) blocks.delete(blocks.keys().next().value!);
    return data;
  };
  return {
    size: blob.size,
    read(into, offset, length, position) {
      let done = 0;
      while (done < length && position + done < blob.size) {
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
    if ((method === "open" || method === "rebase") && args[0] instanceof Blob) args[0] = fromBlob(args[0]);
    const result = (api[method] as (...a: unknown[]) => unknown)(...args);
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
