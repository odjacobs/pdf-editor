import { useEffect, useMemo, useState } from "react";
import type { CommentSource, PageComments } from "./types";

/** Pages asked for at a time, so that a long document streams in. */
export const STRETCH = 50;
/** At most this often, in milliseconds, is what has arrived shown while more is on its way. */
const PUBLISH_EVERY = 150;

interface State {
  source: CommentSource | null;
  byPage: ReadonlyMap<number, PageComments>;
  loading: boolean;
  pagesDone: number;
  error: string | null;
}

const EMPTY: State = { source: null, byPage: new Map(), loading: true, pagesDone: 0, error: null };

/**
 * Every comment in the document, read a stretch of pages at a time, and again
 * whenever `revision` changes. What is on show stays until the new reading of
 * those pages arrives.
 *
 * `source` stands for one document: keep the same object for as long as the
 * document is the same (useMemo). A new one drops what was read and starts over.
 */
export function useComments(source: CommentSource, pageCount: number, revision: number) {
  const [state, setState] = useState<State>(EMPTY);

  useEffect(() => {
    let stale = false;
    const found = new Map<number, PageComments>();
    /** Pages before this one have been read again. */
    let done = 0;
    let published = 0;

    const publish = (loading: boolean, error: string | null) => {
      published = Date.now();
      const upTo = done;
      setState((old) => {
        // Pages not yet read again keep what they had, unless the reading is over.
        const byPage = new Map(found);
        if ((loading || error !== null) && old.source === source) {
          for (const [page, entry] of old.byPage) if (page >= upTo && page < pageCount) byPage.set(page, entry);
        }
        return { source, byPage, loading, pagesDone: upTo, error };
      });
    };

    const read = async () => {
      setState((old) => (old.source === source ? { ...old, loading: true, pagesDone: 0, error: null } : { ...EMPTY, source }));
      try {
        while (done < pageCount) {
          const count = Math.min(STRETCH, pageCount - done);
          const answer = await source.load(done, count);
          if (stale) return;
          for (const entry of answer) if (entry.comments.length) found.set(entry.page, entry);
          done += count;
          if (done < pageCount && (done === count || Date.now() - published >= PUBLISH_EVERY)) publish(true, null);
        }
        publish(false, null);
      } catch (error) {
        if (!stale) publish(false, error instanceof Error ? error.message : String(error));
      }
    };
    void read();
    return () => {
      stale = true;
    };
  }, [source, pageCount, revision]);

  // Until the effect has run for a new source, nothing of the old one is shown.
  const shown = state.source === source ? state : EMPTY;
  const pages = useMemo(() => [...shown.byPage.values()].sort((a, b) => a.page - b.page), [shown.byPage]);
  const total = useMemo(() => pages.reduce((sum, p) => sum + p.comments.length, 0), [pages]);

  return {
    pages,
    /** Comments, not counting replies. */
    total,
    loading: shown.loading,
    pagesDone: shown.pagesDone,
    pageCount,
    error: shown.error,
  };
}
