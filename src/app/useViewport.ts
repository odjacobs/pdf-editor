import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { slotAt, useLongScroll, useVisibleRange, type Slot } from "../components/virtual";
import type { PageInfo, Point } from "../engine/types";

/** CSS pixels per PDF point at 100%. */
export const PT_TO_CSS = 96 / 72;
/** Space between pages in the viewer, in CSS pixels. */
export const PAGE_GAP = 16;
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 8;
const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.25, 1.5, 2, 3, 4, 6, 8];

const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

/** A zoom that follows the viewer's size: the page's width, or the whole page. */
export type Fit = "none" | "width" | "page";
/** Quarter turns of every page, clockwise, for viewing only: nothing in the file changes. */
export type Turn = 0 | 1 | 2 | 3;

/** How pages are set out in the viewer. */
export interface PageLayout {
  /** Pages side by side: 1, or 2 for facing pages. */
  across: 1 | 2;
  /** All pages in one scrolling column; otherwise one row of pages at a time. */
  continuous: boolean;
}

/** One row of pages in the viewer: a page, or two side by side. */
export interface PageRow extends Slot {
  pages: number[];
  /** Width of its pages and the space between them, in CSS pixels. */
  width: number;
}

/** A page's size as shown, which a quarter turn swaps. */
export const turned = (page: PageInfo, turn: Turn): PageInfo =>
  turn % 2 ? { width: page.height, height: page.width } : page;

/**
 * The view of a document's pages in the viewer: the zoom, how the pages are
 * set out, where each row of them sits, which are near the screen, and
 * which page is current.
 */
export function useViewport(pages: PageInfo[] | undefined) {
  const [zoom, setZoom] = useState(1);
  const [fit, setFit] = useState<Fit>("none");
  const [turn, setTurn] = useState<Turn>(0);
  const [pageLayout, setPageLayout] = useState<PageLayout>({ across: 1, continuous: true });
  /** The page in the middle of the viewer (the first of its row). */
  const [current, setCurrent] = useState(0);
  const [viewer, setViewer] = useState<HTMLElement | null>(null);
  /** Where to restore the scroll position to after the layout changes. */
  const anchor = useRef<{ row: number; fraction: number; y: number; across?: { from: number; x: number; inner: number } } | null>(null);
  /** Page to scroll to once the next layout is in place. */
  const pendingScroll = useRef<number | null>(null);
  /** When one row shows at a time: show the end of the row arrived at, not its start. */
  const arriveAtEnd = useRef(false);

  const cssScale = zoom * PT_TO_CSS;
  const { across, continuous } = pageLayout;
  const count = pages?.length ?? 0;
  const rowOf = (page: number) => Math.floor(page / across);
  const currentRow = rowOf(Math.min(current, Math.max(0, count - 1)));

  /** Every row of pages, each placed as in one long column. */
  const rows = useMemo(() => {
    const all: PageRow[] = [];
    let top = PAGE_GAP;
    for (let first = 0; first < count; first += across) {
      const members = Array.from({ length: Math.min(across, count - first) }, (_, k) => first + k);
      const sizes = members.map((i) => turned(pages![i], turn));
      const height = Math.round(Math.max(...sizes.map((s) => s.height)) * cssScale);
      const width = sizes.reduce((w, s) => w + Math.round(s.width * cssScale), 0) + PAGE_GAP * (members.length - 1);
      all.push({ pages: members, top, height, width });
      top += height + PAGE_GAP;
    }
    return all;
  }, [pages, count, across, turn, cssScale]);

  /** The rows as the viewer scrolls over them: all of them, or the current one alone. */
  const slots = useMemo<PageRow[]>(
    () => (continuous ? rows : rows[currentRow] ? [{ ...rows[currentRow], top: PAGE_GAP }] : []),
    [rows, continuous, currentRow],
  );

  /** Height of everything in the viewer, and the width of its widest row. */
  const size = useMemo(() => {
    const last = slots[slots.length - 1];
    const widest = rows.reduce((w, r) => Math.max(w, r.width), 0);
    return { height: last ? last.top + last.height + PAGE_GAP : 0, width: widest + PAGE_GAP * 2 };
  }, [slots, rows]);

  const scroll = useLongScroll(viewer, size.height, (offset) => {
    if (viewer && continuous && rows.length) setCurrent(rows[slotAt(rows, offset + viewer.clientHeight / 2)].pages[0]);
  });
  const [firstSlot, lastSlot] = useVisibleRange(viewer, slots, scroll);
  const visibleRows = slots.slice(firstSlot, lastSlot + 1);

  const goToPage = (index: number, atEnd = false) => {
    if (!viewer || !rows.length) return;
    const target = Math.min(count - 1, Math.max(0, index));
    if (continuous) scroll.scrollTo(rows[rowOf(target)].top - PAGE_GAP / 2);
    else if (rowOf(target) === currentRow) scroll.scrollTo(0);
    else arriveAtEnd.current = atEnd;
    setCurrent(rowOf(target) * across);
  };
  /** Go to a place on a page, given in the page's own points, putting it a third of the way down the viewer. */
  const goTo = (index: number, at?: Point | null) => {
    const row = rows[rowOf(Math.min(count - 1, Math.max(0, index)))];
    // On a turned page the place is somewhere else; the top of the page will do.
    if (!viewer || !row || !at || turn || !continuous) return goToPage(index);
    scroll.scrollTo(Math.max(row.top - PAGE_GAP / 2, row.top + at[1] * cssScale - viewer.clientHeight / 3));
    setCurrent(row.pages[0]);
  };

  /** The next row of pages (by 1) or the one before (by -1). */
  const step = (by: 1 | -1, atEnd = false) => {
    const row = currentRow + by;
    if (row >= 0 && row < rows.length) goToPage(row * across, atEnd);
  };

  /**
   * Note which part of which row is at the top of the view, to put it back
   * there after a change. Given a point of the viewer (from its top-left
   * corner), what is under that point is kept under it instead, sideways too.
   */
  const keepPlace = (point?: { x: number; y: number }) => {
    if (!viewer || !slots.length) return;
    const y = point?.y ?? 0;
    const at = continuous ? slotAt(slots, scroll.offset() + y) : 0;
    anchor.current = {
      row: continuous ? at : currentRow,
      fraction: (scroll.offset() + y - slots[at].top) / slots[at].height,
      y,
      // Rows sit in the middle of the viewer, or of everything it scrolls over when that is wider.
      across: point && { from: viewer.scrollLeft + point.x - Math.max(size.width, viewer.clientWidth) / 2, x: point.x, inner: size.width - PAGE_GAP * 2 },
    };
  };

  /** The zoom at which the current row fills the viewer's width, or fits in it whole. */
  const fitted = (kind: Fit, layout = pageLayout, quarter = turn): number | null => {
    // A viewer with no size is out of sight (its tab is behind another): nothing to fit to.
    if (!viewer || !viewer.clientWidth || !pages?.length || kind === "none") return null;
    const first = Math.floor(Math.min(current, pages.length - 1) / layout.across) * layout.across;
    const sizes = pages.slice(first, first + layout.across).map((p) => turned(p, quarter));
    const width = sizes.reduce((w, s) => w + s.width, 0) * PT_TO_CSS;
    const height = Math.max(...sizes.map((s) => s.height)) * PT_TO_CSS;
    const byWidth = (viewer.clientWidth - PAGE_GAP * (sizes.length + 1)) / width;
    return clampZoom(kind === "width" ? byWidth : Math.min(byWidth, (viewer.clientHeight - PAGE_GAP * 2) / height));
  };

  /** Change the zoom. With `around`, a point of the viewer, the document stays put under that point. */
  const changeZoom = (next: number | ((z: number) => number), around?: { x: number; y: number }) => {
    keepPlace(around);
    setFit("none");
    setZoom((z) => clampZoom(typeof next === "function" ? next(z) : next));
  };
  const zoomIn = () => changeZoom((z) => ZOOM_STEPS.find((s) => s > z + 0.001) ?? MAX_ZOOM);
  const zoomOut = () => changeZoom((z) => ZOOM_STEPS.findLast((s) => s < z - 0.001) ?? MIN_ZOOM);
  /** Zoom to fit, and keep fitting as the viewer is resized, until the zoom is changed by hand. */
  const fitTo = (kind: Fit) => {
    keepPlace();
    setFit(kind);
    const z = fitted(kind);
    if (z) setZoom(z);
  };
  const changeLayout = (next: PageLayout) => {
    keepPlace();
    setPageLayout(next);
    setCurrent((c) => Math.floor(c / next.across) * next.across);
    const z = fitted(fit, next);
    if (z) setZoom(z);
  };
  /** Turn every page a quarter turn, clockwise (1) or back (-1), for viewing only. */
  const turnView = (by: 1 | -1) => {
    keepPlace();
    const next = ((turn + by + 4) % 4) as Turn;
    setTurn(next);
    const z = fitted(fit, pageLayout, next);
    if (z) setZoom(z);
  };

  useLayoutEffect(() => {
    if (!viewer) return;
    // Keep the same part of the same row at the top of the view across changes.
    const kept = anchor.current;
    anchor.current = null;
    if (kept) {
      const slot = continuous ? slots[kept.row] : slots[0];
      if (slot) scroll.scrollTo(slot.top + kept.fraction * slot.height - kept.y);
      const across = kept.across;
      if (across && across.inner > 0) {
        const from = (across.from * (size.width - PAGE_GAP * 2)) / across.inner;
        viewer.scrollLeft = Math.max(size.width, viewer.clientWidth) / 2 + from - across.x;
      }
    }
    const target = pendingScroll.current;
    pendingScroll.current = null;
    if (target !== null) goToPage(target);
  }, [slots]); // eslint-disable-line react-hooks/exhaustive-deps

  // One row at a time: arriving at a row shows its start, or its end when coming back up to it.
  useLayoutEffect(() => {
    if (!viewer || continuous) return;
    scroll.scrollTo(arriveAtEnd.current ? size.height : 0);
    arriveAtEnd.current = false;
  }, [currentRow, continuous]); // eslint-disable-line react-hooks/exhaustive-deps

  // The listeners below are attached once, but always call the latest functions.
  const latest = useRef({ changeZoom, step, fitted, fit, keepPlace, continuous });
  latest.current = { changeZoom, step, fitted, fit, keepPlace, continuous };
  useEffect(() => {
    if (!viewer) return;
    let turnedAt = 0;
    const wheel = (e: WheelEvent) => {
      const now = latest.current;
      if (e.ctrlKey || e.metaKey) {
        // Ctrl+wheel zooms: a step for each notch of a wheel. Pinching on a trackpad arrives the
        // same way, as a stream of small movements, and zooms by as much as the fingers moved.
        e.preventDefault();
        const notch = Math.abs(e.deltaY) >= 50 || e.deltaMode !== WheelEvent.DOM_DELTA_PIXEL;
        const by = notch ? (e.deltaY < 0 ? 1.1 : 1 / 1.1) : Math.exp(-e.deltaY / 100);
        // What is under the pointer stays under it.
        const box = viewer.getBoundingClientRect();
        return now.changeZoom((z) => z * by, { x: e.clientX - box.left, y: e.clientY - box.top });
      }
      if (now.continuous || !e.deltaY || e.shiftKey) return;
      // One row at a time: the wheel moves on to the next row at the end of this one.
      const atEnd = viewer.scrollTop + viewer.clientHeight >= viewer.scrollHeight - 1;
      if (e.deltaY > 0 ? !atEnd : viewer.scrollTop > 0) return;
      e.preventDefault();
      // One row for each push of the wheel, however many events it sends.
      if (e.timeStamp - turnedAt < 250) return;
      turnedAt = e.timeStamp;
      now.step(e.deltaY > 0 ? 1 : -1, e.deltaY < 0);
    };
    // A fitted zoom follows the viewer's size.
    const resize = new ResizeObserver(() => {
      const now = latest.current;
      const z = now.fitted(now.fit);
      if (!z) return;
      now.keepPlace();
      setZoom(z);
    });
    resize.observe(viewer);
    viewer.addEventListener("wheel", wheel, { passive: false });
    return () => {
      viewer.removeEventListener("wheel", wheel);
      resize.disconnect();
    };
  }, [viewer]);

  return {
    zoom,
    fit,
    turn,
    pageLayout,
    cssScale,
    current,
    viewer,
    setViewer,
    /** The rows of pages on or near the screen, each with its place in the scrolled content. */
    visibleRows,
    /** Width of the widest row with its margins, in CSS pixels. */
    width: size.width,
    scroll,
    goToPage,
    goTo,
    step,
    /** Go to a page once the layout that includes it is in place. */
    goToAfterLayout: (index: number) => void (pendingScroll.current = index),
    /** Keep the current page inside a document that now has `count` pages. */
    keepWithin: (count: number) => setCurrent((c) => Math.max(0, Math.min(c, count - 1))),
    /** Back to the top, for a newly opened document. */
    reset: () => {
      setCurrent(0);
      scroll.scrollTo(0);
    },
    changeZoom,
    zoomIn,
    zoomOut,
    fitTo,
    fitWidth: () => fitTo("width"),
    changeLayout,
    turnView,
  };
}
