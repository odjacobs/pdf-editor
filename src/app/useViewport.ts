import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { slotAt, useLongScroll, useVisibleRange } from "../components/virtual";
import type { PageInfo } from "../engine/types";

/** CSS pixels per PDF point at 100%. */
export const PT_TO_CSS = 96 / 72;
/** Space between pages in the viewer, in CSS pixels. */
export const PAGE_GAP = 16;
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 8;
const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.25, 1.5, 2, 3, 4, 6, 8];

const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

/**
 * The view of a document's pages in the scrolling viewer: the zoom, where
 * each page sits, which pages are near the screen, and which is current.
 */
export function useViewport(pages: PageInfo[] | undefined) {
  const [zoom, setZoom] = useState(1);
  /** The page in the middle of the viewer. */
  const [current, setCurrent] = useState(0);
  const [viewer, setViewer] = useState<HTMLElement | null>(null);
  /** Where to restore the scroll position to after a zoom change. */
  const zoomAnchor = useRef<{ page: number; fraction: number } | null>(null);
  /** Page to scroll to once the next layout is in place. */
  const pendingScroll = useRef<number | null>(null);

  const cssScale = zoom * PT_TO_CSS;

  /** Top offset and height of every page inside the scrolling viewer. */
  const layout = useMemo(() => {
    let top = PAGE_GAP;
    return (pages ?? []).map((page) => {
      const height = Math.round(page.height * cssScale);
      const entry = { top, height };
      top += height + PAGE_GAP;
      return entry;
    });
  }, [pages, cssScale]);

  /** Height of everything in the viewer, and the width of its widest page. */
  const size = useMemo(() => {
    const last = layout[layout.length - 1];
    const widest = (pages ?? []).reduce((w, p) => Math.max(w, p.width), 0);
    return { height: last ? last.top + last.height + PAGE_GAP : 0, width: Math.round(widest * cssScale) + PAGE_GAP * 2 };
  }, [layout, pages, cssScale]);

  const scroll = useLongScroll(viewer, size.height, (offset) => {
    if (viewer && layout.length) setCurrent(slotAt(layout, offset + viewer.clientHeight / 2));
  });
  const [firstPage, lastPage] = useVisibleRange(viewer, layout, scroll);

  const goToPage = (index: number) => {
    if (!viewer || !layout.length) return;
    const target = Math.min(layout.length - 1, Math.max(0, index));
    scroll.scrollTo(layout[target].top - PAGE_GAP / 2);
    setCurrent(target);
  };

  const changeZoom = (next: number | ((z: number) => number)) => {
    if (viewer && layout.length) {
      const page = slotAt(layout, scroll.offset());
      zoomAnchor.current = {
        page,
        fraction: (scroll.offset() - layout[page].top) / layout[page].height,
      };
    }
    setZoom((z) => clampZoom(typeof next === "function" ? next(z) : next));
  };
  const zoomIn = () => changeZoom((z) => ZOOM_STEPS.find((s) => s > z + 0.001) ?? MAX_ZOOM);
  const zoomOut = () => changeZoom((z) => ZOOM_STEPS.findLast((s) => s < z - 0.001) ?? MIN_ZOOM);
  /** Zoom so the current page fills the viewer's width. */
  const fitWidth = () => {
    const page = pages?.[current];
    if (viewer && page) changeZoom((viewer.clientWidth - PAGE_GAP * 2) / (page.width * PT_TO_CSS));
  };

  useLayoutEffect(() => {
    if (!viewer) return;
    // Keep the same part of the same page at the top of the view across zooms.
    const anchor = zoomAnchor.current;
    zoomAnchor.current = null;
    if (anchor && layout[anchor.page]) {
      scroll.scrollTo(layout[anchor.page].top + anchor.fraction * layout[anchor.page].height);
    }
    const target = pendingScroll.current;
    pendingScroll.current = null;
    if (target !== null) goToPage(target);
  }, [layout]); // eslint-disable-line react-hooks/exhaustive-deps

  // Ctrl+wheel zooms. Attached once, but always calls the latest changeZoom.
  const latestZoom = useRef(changeZoom);
  latestZoom.current = changeZoom;
  useEffect(() => {
    if (!viewer) return;
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      latestZoom.current((z) => z * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
    };
    viewer.addEventListener("wheel", wheel, { passive: false });
    return () => viewer.removeEventListener("wheel", wheel);
  }, [viewer]);

  return {
    zoom,
    cssScale,
    current,
    viewer,
    setViewer,
    layout,
    /** Width of the widest page with its margins, in CSS pixels. */
    width: size.width,
    scroll,
    firstPage,
    lastPage,
    goToPage,
    /** Go to a page once the layout that includes it is in place. */
    goToAfterLayout: (index: number) => void (pendingScroll.current = index),
    /** Keep the current page inside a document that now has `count` pages. */
    keepWithin: (count: number) => setCurrent((c) => Math.min(c, count - 1)),
    /** Back to the top, for a newly opened document. */
    reset: () => {
      setCurrent(0);
      scroll.scrollTo(0);
    },
    changeZoom,
    zoomIn,
    zoomOut,
    fitWidth,
  };
}
