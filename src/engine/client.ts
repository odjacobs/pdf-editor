import type {
  Rect,
  DocInfo,
  DocSource,
  EngineApi,
  EngineMethod,
  EngineRequest,
  EngineResponse,
  PageInfo,
  RenderResult,
} from "./types";

type Pending = { resolve: (value: unknown) => void; reject: (reason: Error) => void };

/** One engine in its own worker. */
class Remote {
  private worker = new Worker(new URL("./engine.worker.ts", import.meta.url), { type: "module" });
  private pending = new Map<number, Pending>();
  private nextId = 1;

  constructor() {
    this.worker.onmessage = (event: MessageEvent<EngineResponse>) => {
      const msg = event.data;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error));
    };
  }

  call<K extends EngineMethod>(method: K, ...args: Parameters<EngineApi[K]>): Promise<ReturnType<EngineApi[K]>> {
    const id = this.nextId++;
    const request: EngineRequest = { id, method, args };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.worker.postMessage(request);
    });
  }
}

/** A picture of a page, or of part of one, as the strips it was drawn in. */
export interface RenderedPage {
  /** The part of the whole page's picture that this is, in its pixels. */
  area: Rect;
  strips: RenderResult[];
}

interface RenderJob {
  index: number;
  scale: number;
  area: Rect;
  signal: AbortSignal;
  resolve: (result: RenderResult | null) => void;
  reject: (reason: Error) => void;
}

/**
 * A picture is drawn in strips of about this many pixels, shared among the
 * drawing engines. Small strips cost a simple page nothing, and let a dense
 * drawing use every engine even when only a screenful of it is wanted.
 */
const STRIP_PIXELS = 400_000;

const hasHistory = (value: unknown): value is DocInfo =>
  typeof value === "object" && value !== null && "history" in value && "pages" in value;

/**
 * Main-thread handle to the engines. One engine holds the document being
 * edited and answers everything except drawing. Several more only draw:
 * each has the same file open and is sent the bytes every edit adds, so it
 * always shows the same document. Pages are then drawn on several
 * processor cores at once, and an edit never waits for drawing to finish.
 */
export class EngineClient {
  private editor = new Remote();
  private drawers: Remote[] = [];
  private idle: Remote[] = [];
  /** Ids of the edits the drawing engines hold, and how many are in effect. */
  private known: number[] = [];
  private knownPosition = 0;
  /** Settles once the drawing engines have been told everything the editing one has done. */
  private synced: Promise<unknown> = Promise.resolve();
  private renderQueue: RenderJob[] = [];
  private pumping = false;
  /** Waiting for every drawing engine to finish what it is drawing. */
  private whenStill: (() => void)[] = [];

  constructor() {
    const cores = navigator.hardwareConcurrency || 4;
    const count = Math.max(1, Math.min(6, cores - 2));
    for (let i = 0; i < count; i++) this.drawers.push(new Remote());
    this.idle = [...this.drawers];
  }

  async call<K extends EngineMethod>(
    method: K,
    ...args: Parameters<EngineApi[K]>
  ): Promise<ReturnType<EngineApi[K]>> {
    const result = await this.editor.call(method, ...args);
    if (method === "open" || method === "rebase") {
      const [source, second] = args as [DocSource, unknown];
      if (method === "open" || second === true) [this.known, this.knownPosition] = [[], 0];
      // What the editing engine read to find its way around a served file, the drawing engines fetch at once.
      const served = typeof source === "object" && "url" in source;
      const theirs = served ? { ...source, first: await this.editor.call("blocksRead") } : source;
      this.toDrawers((d) => (d.call as (m: string, ...a: unknown[]) => Promise<unknown>)(method, theirs, second, false));
    } else if (method === "close") {
      this.toDrawers((d) => d.call("close"));
    }
    const info = hasHistory(result) ? result : hasHistory((result as { info?: unknown })?.info) ? (result as { info: DocInfo }).info : null;
    if (info) this.follow(info.history);
    return result;
  }

  /**
   * Run `work`, which changes the file under the engines, while nothing is
   * being drawn from it: after the drawing in progress, and before any more.
   * Drawing resumes once the engines have taken up whatever `work` gave them.
   */
  whileStill<T>(work: () => Promise<T>): Promise<T> {
    const done = this.synced.then(async () => {
      if (this.idle.length < this.drawers.length) await new Promise<void>((resolve) => this.whenStill.push(resolve));
      return work();
    });
    this.synced = done.catch(() => undefined);
    return done;
  }

  /** Queue something for every drawing engine, after what they were told before. */
  private toDrawers(send: (drawer: Remote) => Promise<unknown>) {
    this.synced = this.synced
      .then(() => Promise.all(this.drawers.map(send)))
      .catch((err) => console.error("A drawing engine could not keep up with the document", err));
  }

  /** Bring the drawing engines to the editing engine's place in the history. */
  private follow(history: DocInfo["history"]) {
    let same = 0;
    while (same < this.known.length && same < history.ids.length && this.known[same] === history.ids[same]) same++;
    if (same === history.ids.length && same === this.known.length && history.position === this.knownPosition) return;
    const fresh = same < history.ids.length;
    [this.known, this.knownPosition] = [history.ids, history.position];
    this.synced = this.synced
      .then(async () => {
        const added = fresh ? await this.editor.call("sections", same) : [];
        await Promise.all(this.drawers.map((d) => d.call("follow", same, added, history.position)));
      })
      .catch((err) => console.error("A drawing engine could not keep up with the document", err));
  }

  /**
   * Draw a page at `scale` pixels per point, or just `part` of that picture
   * (in its pixels), resolving to null if `signal` aborts first. A large
   * picture is drawn as several strips at once. The newest request goes
   * first, so that pages scrolled past (and aborted) never cost a render.
   */
  async render(
    index: number,
    scale: number,
    page: PageInfo,
    signal: AbortSignal,
    part?: Rect,
  ): Promise<RenderedPage | null> {
    const width = Math.max(1, Math.round(page.width * scale));
    const height = Math.max(1, Math.round(page.height * scale));
    const area: Rect = part ?? [0, 0, width, height];
    const [left, top, right, bottom] = area;
    const pixels = (right - left) * (bottom - top);
    const count = Math.max(1, Math.min(this.drawers.length, bottom - top, Math.round(pixels / STRIP_PIXELS)));
    const jobs: Promise<RenderResult | null>[] = [];
    // Queued last strip first: the queue is served from its end.
    for (let i = count - 1; i >= 0; i--) {
      const rows = [top + Math.floor(((bottom - top) * i) / count), top + Math.floor(((bottom - top) * (i + 1)) / count)];
      const strip: Rect = [left, rows[0], right, rows[1]];
      jobs.unshift(
        new Promise((resolve, reject) => this.renderQueue.push({ index, scale, area: strip, signal, resolve, reject })),
      );
    }
    void this.pumpRenders();
    const strips = await Promise.all(jobs);
    if (strips.some((s) => !s)) {
      for (const strip of strips) strip?.bitmap?.close();
      return null;
    }
    return { area, strips: strips as RenderResult[] };
  }

  private async pumpRenders() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      // Nothing is drawn until the drawing engines have the latest edits.
      for (let seen; seen !== this.synced; ) await (seen = this.synced);
      while (this.idle.length && this.renderQueue.length) {
        const job = this.renderQueue.pop()!;
        if (job.signal.aborted) {
          job.resolve(null);
          continue;
        }
        const drawer = this.idle.pop()!;
        drawer
          .call("renderPage", job.index, job.scale, job.area)
          .then((result) => {
            if (!job.signal.aborted) return job.resolve(result);
            result.bitmap?.close();
            job.resolve(null);
          }, job.reject)
          .finally(() => {
            this.idle.push(drawer);
            if (this.idle.length === this.drawers.length) for (const resolve of this.whenStill.splice(0)) resolve();
            void this.pumpRenders();
          });
      }
    } finally {
      this.pumping = false;
    }
    // Work that arrived while waiting above.
    if (this.idle.length && this.renderQueue.length) void this.pumpRenders();
  }
}
