import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EngineClient } from "../../engine/client";
import type { PageHits, SearchHit, SearchOptions } from "../../engine/types";

/** The selected hit: a page, and which of that page's hits. */
export interface ActiveHit {
  page: number;
  index: number;
}

/** Shorter queries than this search nothing. */
export const MIN_QUERY = 2;
/** How long typing has to stop before the search starts, in milliseconds. */
const DEBOUNCE = 200;
/** Shared by every page without hits, so that React sees it has not changed. */
const NONE: SearchHit[] = [];

/** The query as it counts: whitespace runs as one space, none at either end. */
const tidy = (query: string) => query.replace(/\s+/g, " ").trim();

/** Where `page` is, or would go, in an ascending list of pages. */
export function pageIndex(pages: readonly number[], page: number): number {
  let low = 0;
  let high = pages.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (pages[mid] < page) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Everything that makes one search different from another. */
interface Job {
  engine: EngineClient;
  text: string;
  matchCase: boolean;
  wholeWord: boolean;
  revision: number;
  pageCount: number;
}

const sameJob = (a: Job | null, b: Job) =>
  !!a &&
  a.engine === b.engine &&
  a.text === b.text &&
  a.matchCase === b.matchCase &&
  a.wholeWord === b.wholeWord &&
  a.revision === b.revision &&
  a.pageCount === b.pageCount;

/**
 * The results as they are being gathered. This is changed in place; React is
 * only ever shown copies of it (see Shown), at most one a frame.
 */
interface Store {
  job: Job | null;
  abort: AbortController;
  /** Counts searches, so the list knows when to start again from the top. */
  generation: number;
  hits: Map<number, SearchHit[]>;
  pages: number[];
  total: number;
  pagesDone: number;
  running: boolean;
  failed: boolean;
  active: ActiveHit | null;
  /** Whether the active hit is still the search's choice rather than the user's. */
  auto: boolean;
  /** The page the search's choice of active hit starts looking from. */
  from: number;
  frame: number;
}

const emptyStore = (generation: number, from: number): Store => ({
  job: null,
  abort: new AbortController(),
  generation,
  hits: new Map(),
  pages: [],
  total: 0,
  pagesDone: 0,
  running: false,
  failed: false,
  active: null,
  auto: true,
  from,
  frame: 0,
});

/**
 * Make the active hit the first at or after the page asked for. With none
 * there, it waits for the search to end and then wraps to the first of all.
 */
function choose(store: Store) {
  if (!store.auto) return;
  let page = store.pages[pageIndex(store.pages, store.from)];
  if (page === undefined && !store.running) page = store.pages[0];
  if (page === undefined) store.active = null;
  else if (store.active?.page !== page) store.active = { page, index: 0 };
}

/** What a render sees of the store. */
function show(store: Store) {
  const { generation, hits, total, pagesDone, running, failed, active, job } = store;
  return {
    generation,
    hits,
    pages: store.pages.slice(),
    total,
    pagesDone,
    running,
    failed,
    active,
    /** Pages in the document that was searched; 0 when nothing has been. */
    pageCount: job?.pageCount ?? 0,
  };
}

/**
 * The state of the search box and its results. The search starts when typing
 * pauses (or on `submit`), and again when an option or the document changes.
 */
export function useSearch(engine: EngineClient, pageCount: number, revision: number) {
  const [query, setQueryState] = useState("");
  const [options, setOptionsState] = useState<SearchOptions>({});
  const store = useRef<Store>(emptyStore(0, 0));
  const [shown, setShown] = useState(() => show(store.current));
  const timer = useRef(0);
  const typed = useRef("");
  // The newest values, for callbacks that may run before the next render.
  const latest = useRef({ query, options, engine, pageCount, revision });
  Object.assign(latest.current, { engine, pageCount, revision });

  /** Show the store as it now is, without waiting for the next frame. */
  const publish = useCallback(() => {
    const s = store.current;
    cancelAnimationFrame(s.frame);
    s.frame = 0;
    setShown(show(s));
  }, []);

  /** The search the box and the document now call for, or null for none. */
  const wanted = useCallback((): Job | null => {
    const { query, options, engine, pageCount, revision } = latest.current;
    const text = tidy(query);
    if ([...text].length < MIN_QUERY || !pageCount) return null;
    return { engine, text, matchCase: !!options.matchCase, wholeWord: !!options.wholeWord, revision, pageCount };
  }, []);

  /** Abort any search and forget its results. */
  const stop = useCallback(() => {
    const old = store.current;
    clearTimeout(timer.current);
    old.abort.abort();
    cancelAnimationFrame(old.frame);
    // Where the user was is where the next search looks first.
    store.current = emptyStore(old.generation + 1, old.active?.page ?? old.from);
  }, []);

  const start = useCallback(
    (job: Job, fromPage?: number) => {
      stop();
      const s = store.current;
      s.job = job;
      s.running = true;
      if (fromPage !== undefined) s.from = fromPage;
      publish();

      const found = (batch: PageHits[], pagesDone: number) => {
        if (s.abort.signal.aborted) return;
        s.pagesDone = pagesDone;
        if (batch.length) {
          // A batch is one stretch of neighbouring pages, in order, so it goes in as one piece.
          s.pages.splice(pageIndex(s.pages, batch[0].page), 0, ...batch.map((p) => p.page));
          for (const { page, hits } of batch) {
            s.hits.set(page, hits);
            s.total += hits.length;
          }
        }
        s.frame ||= requestAnimationFrame(() => {
          choose(s);
          publish();
        });
      };
      const end = (failed: boolean) => {
        // A search that has been replaced has nothing more to say.
        if (store.current !== s || s.abort.signal.aborted) return;
        s.running = false;
        s.failed = failed;
        choose(s);
        publish();
      };
      job.engine
        .search(job.text, { matchCase: job.matchCase, wholeWord: job.wholeWord }, job.pageCount, found, s.abort.signal)
        .then(
          () => end(false),
          (err) => {
            console.error("The search failed", err);
            end(true);
            // Drop the stretches still queued.
            s.abort.abort();
          },
        );
    },
    [publish, stop],
  );

  const text = tidy(query);
  const matchCase = !!options.matchCase;
  const wholeWord = !!options.wholeWord;

  useEffect(() => {
    const isTyping = text !== typed.current;
    typed.current = text;
    const job = wanted();
    if (!job) {
      if (store.current.job) {
        stop();
        publish();
      }
      return;
    }
    if (sameJob(store.current.job, job)) return;
    timer.current = window.setTimeout(() => start(job), isTyping ? DEBOUNCE : 0);
    return () => clearTimeout(timer.current);
  }, [engine, text, matchCase, wholeWord, revision, pageCount, wanted, start, stop, publish]);

  // Leaving: abort. (The store is then empty, so a remount searches afresh.)
  useEffect(() => stop, [stop]);

  const setQuery = useCallback((q: string) => {
    latest.current.query = q;
    setQueryState(q);
  }, []);

  const setOptions = useCallback((o: SearchOptions) => {
    latest.current.options = o;
    setOptionsState(o);
  }, []);

  /**
   * Search now instead of waiting for typing to pause, choosing the first hit
   * at or after `fromPage`. Returns true if this started a new search, false
   * if the box's search was already started (or there is nothing to search).
   */
  const submit = useCallback(
    (fromPage?: number): boolean => {
      const job = wanted();
      if (!job) return false;
      const s = store.current;
      if (!sameJob(s.job, job)) {
        start(job, fromPage);
        return true;
      }
      if (fromPage !== undefined && s.auto) {
        s.from = fromPage;
        choose(s);
        publish();
      }
      return false;
    },
    [wanted, start, publish],
  );

  const select = useCallback(
    (page: number, index: number) => {
      const s = store.current;
      if (!s.hits.get(page)?.[index]) return;
      s.auto = false;
      s.active = { page, index };
      publish();
    },
    [publish],
  );

  /** Select the hit `by` places on from the active one, wrapping around, and return it. */
  const step = useCallback(
    (by: 1 | -1): ActiveHit | null => {
      const { pages, hits, active, from } = store.current;
      if (!pages.length) return null;
      let page: number;
      let index: number;
      if (active && hits.get(active.page)?.[active.index + by]) {
        [page, index] = [active.page, active.index + by];
      } else {
        // The neighbouring page with hits; with nothing active, the one at or before `from`.
        const at = pageIndex(pages, active?.page ?? from);
        const to = active ? at + by : by > 0 ? at : at - 1;
        page = pages[(to + pages.length) % pages.length];
        index = by > 0 ? 0 : hits.get(page)!.length - 1;
      }
      select(page, index);
      return { page, index };
    },
    [select],
  );

  const next = useCallback(() => step(1), [step]);
  const previous = useCallback(() => step(-1), [step]);

  const clear = useCallback(() => {
    setQuery("");
    stop();
    store.current.from = 0;
    publish();
  }, [setQuery, stop, publish]);

  return useMemo(() => {
    const { hits, ...results } = shown;
    /** The hits on a page, the same array each time it is asked for. */
    const hitsOn = (page: number): SearchHit[] => hits.get(page) ?? NONE;
    return { query, options, setQuery, setOptions, ...results, hitsOn, select, next, previous, submit, clear };
  }, [query, options, shown, setQuery, setOptions, select, next, previous, submit, clear]);
}
