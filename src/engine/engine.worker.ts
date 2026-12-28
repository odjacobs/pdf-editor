/// The engine in a Web Worker, so that parsing and rendering never block the
/// UI thread. The engine itself is in engine.ts.
import type * as MuPDF from "mupdf";
import { IN_MEMORY_LIMIT, inBlocks } from "./blocks";
import { createEngine } from "./engine";
import { prepareScripts } from "./scripts-runtime";
import scriptsWasm from "@jitl/quickjs-wasmfile-release-sync/wasm?url";
import type { EngineApi, EngineRequest, EngineResponse, RemoteFile, RenderResult } from "./types";
import { objectOffsets, smallObjectBlocks } from "./xref";

// Reading a file synchronously is allowed only in workers; TypeScript's page types leave it out.
declare const FileReaderSync: { new (): { readAsArrayBuffer(blob: Blob): ArrayBuffer } };


/**
 * A file picked in the browser. Small blocks, so that the many scattered
 * small things MuPDF reads to find its way around a long document (every
 * page's entry, each time the document is loaded afresh after an edit or
 * an undo) all stay in memory; more at once when reading on through a picture.
 */
function fromBlob(blob: Blob) {
  const reader = new FileReaderSync();
  return inBlocks(blob.size, (from, to) => new Uint8Array(reader.readAsArrayBuffer(blob.slice(from, to))), 1 << 16, 16);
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
const REMOTE_LIST = 1100;
/** Objects up to this size are fetched up front (see smallObjects). */
const SMALL_OBJECT = 1 << 16;
/** What has been read of the file being served, by its address less the query. */
let served: { address: string; blocks: Map<number, Uint8Array> } | undefined;

function get(url: string): Uint8Array {
  const request = new XMLHttpRequest();
  request.open("GET", url, false);
  request.responseType = "arraybuffer";
  request.send();
  if (request.status !== 200) throw new Error(`The program cannot read the file (${request.status})`);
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

/**
 * The blocks of a served file that hold its small objects, found from the
 * file's own index in a handful of requests. MuPDF reads these one at a
 * time as it finds its way around a file: every page's entry, for one.
 * Fetched together first, opening a long document takes a few requests in
 * place of hundreds.
 */
async function smallObjects(file: RemoteFile): Promise<number[] | undefined> {
  const more = file.url.includes("?") ? "&" : "?";
  const read = async (from: number, to: number) =>
    new Uint8Array(await (await fetch(`${file.url}${more}from=${from}&to=${to}`)).arrayBuffer());
  const inflate = async (data: Uint8Array) => {
    const unpacked = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("deflate"));
    return new Uint8Array(await new Response(unpacked).arrayBuffer());
  };
  const offsets = await objectOffsets(file.size, read, inflate);
  return offsets ? smallObjectBlocks(offsets, file.size, REMOTE_BLOCK, SMALL_OBJECT, REMOTE_LIST) : undefined;
}

const isRemote = (value: unknown): value is RemoteFile =>
  typeof value === "object" && value !== null && typeof (value as RemoteFile).url === "string";

// Loaded lazily (not as a static import) so the message handler below is
// installed before mupdf's top-level await on its WASM binary resolves.
const mupdfReady: Promise<typeof MuPDF> = import("mupdf");
let api: EngineApi | undefined;

const post = (self as unknown as Worker).postMessage.bind(self);

/** What an engine that only draws is asked for: it runs no scripts, and need not load what runs them. */
const DRAWING = new Set(["open", "rebase", "renderPage", "searchPages", "follow", "setLayerVisible", "blocksRead", "close", "compareStart", "compareRead", "compareRelease"]);

/** Settles when the last message's turn has come: messages are dealt with in the order they arrive, whatever each has to wait for. */
let turn: Promise<unknown> = Promise.resolve();

self.onmessage = async (event: MessageEvent<EngineRequest>) => {
  const { id, method, args } = event.data;
  let response: EngineResponse;
  const transfer: Transferable[] = [];
  try {
    // Engine methods are synchronous, so what runs document scripts is loaded before any that might.
    // A document is still worked on when it cannot be; its scripts are then not run.
    const before = turn;
    turn = (async () => {
      await before;
      await mupdfReady;
      if (!DRAWING.has(method)) await prepareScripts(scriptsWasm).catch((err) => console.error("Document scripts cannot be run", err));
    })().catch(() => undefined);
    await turn;
    // One engine only, however many messages were waiting for it.
    const mupdf = await mupdfReady;
    api ??= createEngine(mupdf);
    if (method === "open" || method === "rebase") {
      if (args[0] instanceof Blob) args[0] = fromBlob(args[0]);
      else if (isRemote(args[0])) {
        const served = args[0];
        // The first engine to open a large file works out what to fetch up front; the others are told.
        if (!served.first && !served.sameUntil && served.size > IN_MEMORY_LIMIT) served.first = await smallObjects(served);
        args[0] = fromRemote(served);
      }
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
