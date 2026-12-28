import type {
  ComparePageRead,
  CompareSession,
  Rect,
  DocInfo,
  DocSource,
  EngineApi,
  EngineMethod,
  EngineRequest,
  EngineResponse,
  LayerInfo,
  PageHits,
  PageInfo,
  RenderResult,
  SearchOptions,
  CompareOptions,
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

  /** Stop the worker. Anything still asked of it fails. */
  terminate() {
    this.worker.terminate();
    for (const entry of this.pending.values()) entry.reject(new Error("The engine was closed"));
    this.pending.clear();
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

/**
 * Pages searched, or read for comparing, in one go by one engine: few enough
 * that a picture never waits long behind them.
 */
const SEARCH_STRETCH = 24;

/** A file the drawing engines are only sent for comparing when no larger than this: each takes a copy. */
const COMPARE_SHARE_MOST = 64 << 20;

/** Work for a drawing engine that can wait for the pictures to be drawn. */
interface Task {
  signal: AbortSignal;
  /** Do it on the engine given. */
  run: (drawer: Remote) => Promise<void>;
  /** It is no longer wanted. */
  drop: () => void;
}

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
  private taskQueue: Task[] = [];
  /** The file being compared with, to send to the drawing engines. */
  private compared: { bytes: Uint8Array; password?: string } | null = null;
  private pumping = false;
  /** Waiting for every drawing engine to finish what it is drawing. */
  private whenStill: (() => void)[] = [];

  /** What the drawing engines were last given to open, to give to new ones (see wake). */
  private opened: { source: DocSource; password: unknown } | null = null;
  private history: DocInfo["history"] | null = null;
  /** Layers shown or hidden since the document was opened: new drawing engines are told (see wake). */
  private layerChoices = new Map<number, boolean>();
  private resting = false;

  constructor() {
    this.startDrawers();
  }

  private startDrawers() {
    const cores = navigator.hardwareConcurrency || 4;
    const count = Math.max(1, Math.min(6, cores - 2));
    for (let i = 0; i < count; i++) this.drawers.push(new Remote());
    this.idle = [...this.drawers];
  }

  /**
   * Let go of the drawing engines, and the memory each holds, while the
   * document is out of sight (another tab is in front). The document stays
   * open in the editing engine; anything asked to be drawn waits for wake.
   */
  rest() {
    this.resting = true;
    // Once nothing is being drawn, and before anything more is.
    void this.whileStill(async () => {
      if (!this.resting) return;
      for (const drawer of this.drawers) drawer.terminate();
      [this.drawers, this.idle] = [[], []];
    });
  }

  /** Start the drawing engines again after rest, and bring them to where the document is. */
  wake() {
    this.resting = false;
    this.synced = this.synced.then(() => {
      if (this.drawers.length || this.resting) return;
      this.startDrawers();
      const opened = this.opened;
      if (!opened) return;
      [this.known, this.knownPosition] = [[], 0];
      const again = Promise.all(
        this.drawers.map(async (d) => {
          await (d.call as (m: string, ...a: unknown[]) => Promise<unknown>)("open", opened.source, opened.password, false);
          for (const [id, visible] of this.layerChoices) await d.call("setLayerVisible", id, visible).catch(() => undefined);
        }),
      );
      if (this.history) this.follow(this.history);
      return again;
    });
    this.synced = this.synced.catch((err) => console.error("The drawing engines could not be started again", err));
    void this.pumpRenders();
  }

  /** Stop every engine: the document's tab has been closed. */
  dispose() {
    for (const drawer of this.drawers) drawer.terminate();
    [this.drawers, this.idle, this.renderQueue, this.taskQueue] = [[], [], [], []];
    this.compared = null;
    this.editor.terminate();
  }

  async call<K extends EngineMethod>(
    method: K,
    ...args: Parameters<EngineApi[K]>
  ): Promise<ReturnType<EngineApi[K]>> {
    const result = await this.editor.call(method, ...args);
    if (method === "open" || method === "rebase") {
      const [source, second] = args as [DocSource, unknown];
      if (method === "open" || second === true) {
        [this.known, this.knownPosition] = [[], 0];
        this.layerChoices.clear();
      }
      // What the editing engine read to find its way around a served file, the drawing engines fetch at once.
      const served = typeof source === "object" && "url" in source;
      const theirs = served ? { ...source, first: await this.editor.call("blocksRead") } : source;
      this.opened = { source: theirs, password: method === "open" ? second : this.opened?.password };
      this.toDrawers((d) => (d.call as (m: string, ...a: unknown[]) => Promise<unknown>)(method, theirs, second, false));
    } else if (method === "compareStart") {
      const [bytes, , password] = args as [Uint8Array, unknown, string | undefined];
      this.compared = { bytes, password };
    } else if (method === "compareRelease") {
      this.compared = null;
    } else if (method === "close") {
      this.compared = null;
      [this.opened, this.history] = [null, null];
      this.toDrawers((d) => d.call("close"));
    } else if (method === "setLayerVisible") {
      const [id, visible] = args as [number, boolean];
      for (const layer of result as LayerInfo[]) this.layerChoices.set(layer.id, layer.visible);
      this.toDrawers((d) => d.call("setLayerVisible", id, visible));
    }
    const info = hasHistory(result) ? result : hasHistory((result as { info?: unknown })?.info) ? (result as { info: DocInfo }).info : null;
    if (info) this.follow((this.history = info.history));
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

  /**
   * Find text in the whole document, `pages` long. The pages are searched a
   * stretch at a time by the drawing engines, between the pictures they
   * draw, and `found` is given each stretch's results as they come, which
   * is not in page order. Resolves when every page has been searched, or
   * `signal` aborts.
   */
  async search(
    query: string,
    options: SearchOptions,
    pages: number,
    found: (hits: PageHits[], pagesDone: number) => void,
    signal: AbortSignal,
  ): Promise<void> {
    let done = 0;
    const stretches = this.inStretches(
      pages,
      signal,
      (drawer, from, count) => drawer.call("searchPages", query, options, from, count),
      (hits, _from, count) => {
        done += count;
        found(hits, done);
      },
    );
    await Promise.all(stretches);
  }

  /**
   * Read the pages of both documents for the comparison just set up, on the
   * drawing engines, and give what they read to the editing engine, which
   * then has only to hold the pages against each other. Nothing is done for
   * a short comparison, a very large other file or when there are no drawing
   * engines: compareStep reads whatever it has not been given.
   */
  async compareRead(
    session: CompareSession,
    options: CompareOptions,
    progress: (done: number, total: number) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const other = this.compared;
    const open = options.openPages?.length ?? session.openPageCount;
    const theirs = options.otherPages?.length ?? session.otherPageCount;
    const pages = options.openIs === "new" ? { old: theirs, new: open } : { old: open, new: theirs };
    if (!other || !this.drawers.length || open + theirs <= 2 * SEARCH_STRETCH || other.bytes.length > COMPARE_SHARE_MOST) return;
    /** The drawing engines that have been given the other file. */
    const holding = new Map<Remote, Promise<unknown>>();
    let done = 0;
    let failed = false;
    const read = async (side: "old" | "new") => {
      const reads: ComparePageRead[] = new Array(pages[side]);
      await Promise.all(
        this.inStretches(
          pages[side],
          signal,
          async (drawer, from, count) => {
            // After one engine has failed the rest is left to the editing one.
            if (failed) return [];
            if (!holding.has(drawer)) holding.set(drawer, drawer.call("compareStart", other.bytes, options, other.password));
            await holding.get(drawer);
            return drawer.call("compareRead", side, from, count);
          },
          (stretch, from) => {
            for (let i = 0; i < stretch.length; i++) reads[from + i] = stretch[i];
            done += stretch.length;
            progress(done, open + theirs + Math.max(open, theirs));
          },
        ),
      );
      return reads;
    };
    // Stop is heard at once, whatever the engines are still busy with.
    const stopped = new Promise<null>((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true }));
    try {
      const all = await Promise.race([Promise.all([read("old"), read("new")]), stopped]);
      if (!all || signal.aborted) return;
      await this.editor.call("compareTake", "old", all[0]);
      await this.editor.call("compareTake", "new", all[1]);
    } catch (err) {
      failed = true;
      console.warn("The drawing engines could not read the pages to compare", err);
    } finally {
      for (const drawer of holding.keys()) {
        if (this.drawers.includes(drawer)) void drawer.call("compareRelease").catch(() => undefined);
      }
    }
  }

  /**
   * Share `pages` pages out among the drawing engines, a stretch at a time,
   * handing each stretch's result to `got` unless `signal` has aborted.
   */
  private inStretches<T>(
    pages: number,
    signal: AbortSignal,
    send: (drawer: Remote, from: number, count: number) => Promise<T>,
    got: (result: T, from: number, count: number) => void,
  ): Promise<void>[] {
    const stretches: Promise<void>[] = [];
    // Queued last stretch first: the queue is served from its end.
    for (let from = Math.floor((pages - 1) / SEARCH_STRETCH) * SEARCH_STRETCH; from >= 0; from -= SEARCH_STRETCH) {
      const count = Math.min(SEARCH_STRETCH, pages - from);
      stretches.push(
        new Promise<void>((resolve, reject) =>
          this.taskQueue.push({
            signal,
            run: (drawer) =>
              send(drawer, from, count).then((result) => {
                if (!signal.aborted) got(result, from, count);
                resolve();
              }, reject),
            drop: resolve,
          }),
        ),
      );
    }
    void this.pumpRenders();
    return stretches;
  }

  private async pumpRenders() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      // Nothing is drawn until the drawing engines have the latest edits.
      for (let seen; seen !== this.synced; ) await (seen = this.synced);
      while (this.idle.length && (this.renderQueue.length || this.taskQueue.length)) {
        // Pictures come first: searching and comparing fill in between them.
        const job = this.renderQueue.pop();
        if (!job) {
          const task = this.taskQueue.pop()!;
          if (task.signal.aborted) {
            task.drop();
            continue;
          }
          const drawer = this.idle.pop()!;
          void task.run(drawer).finally(() => this.freed(drawer));
          continue;
        }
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
          .finally(() => this.freed(drawer));
      }
    } finally {
      this.pumping = false;
    }
    // Work that arrived while waiting above.
    if (this.idle.length && (this.renderQueue.length || this.taskQueue.length)) void this.pumpRenders();
  }

  /** A drawing engine has finished what it was given. */
  private freed(drawer: Remote) {
    this.idle.push(drawer);
    if (this.idle.length === this.drawers.length) for (const resolve of this.whenStill.splice(0)) resolve();
    void this.pumpRenders();
  }
}
