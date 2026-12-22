import { useEffect, useLayoutEffect, useRef, useState } from "react";

/** Where one item of a long list sits along the scrolling axis, in CSS pixels. */
export interface Slot {
  top: number;
  height: number;
}

/** The last item that starts at or before `offset` (the first item if none does). */
export function slotAt(layout: Slot[], offset: number): number {
  let low = 0;
  let high = layout.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (layout[mid].top <= offset) low = mid;
    else high = mid - 1;
  }
  return low;
}

/** The gap between items nearest to `offset`: 0 is before the first item. */
export function gapAt(layout: Slot[], offset: number): number {
  if (!layout.length) return 0;
  const i = slotAt(layout, offset);
  return offset < layout[i].top + layout[i].height / 2 ? i : i + 1;
}

/**
 * The first and last items of `layout` worth having in the page: those in
 * view in `container` and a screenful either side. A document of thousands
 * of pages then costs the browser no more than one of ten.
 */
export function useVisibleRange(container: HTMLElement | null, layout: Slot[], scroll?: LongScroll): [number, number] {
  const [range, setRange] = useState<[number, number]>([0, 0]);

  const measure = () => {
    if (!container || !layout.length) return;
    const { clientHeight } = container;
    const scrollTop = scroll ? scroll.offset() : container.scrollTop;
    const first = slotAt(layout, scrollTop - clientHeight);
    const last = slotAt(layout, scrollTop + 2 * clientHeight);
    setRange((r) => (r[0] === first && r[1] === last ? r : [first, last]));
  };

  // Before paint, so a zoom or an edit never shows a frame of the wrong pages.
  useLayoutEffect(measure, [container, layout, scroll?.shift]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!container) return;
    container.addEventListener("scroll", measure, { passive: true });
    const resize = new ResizeObserver(measure);
    resize.observe(container);
    return () => {
      container.removeEventListener("scroll", measure);
      resize.disconnect();
    };
  }, [container, layout]); // eslint-disable-line react-hooks/exhaustive-deps

  const last = Math.min(range[1], layout.length - 1);
  return [Math.min(range[0], Math.max(last, 0)), last];
}

/**
 * Browsers stop laying out an element somewhere past 16 to 33 million pixels
 * tall, which a long document reaches at high zoom. Past this height the
 * scrolling area stays this tall and the content is slid along inside it.
 */
export const MAX_SCROLL_HEIGHT = 8_000_000;

export interface LongScroll {
  /** Height to give the scrolling content. */
  height: number;
  /** Subtract from an item's place in the layout to get its place in the content. */
  shift: number;
  /** The layout offset at the top of the view. */
  offset(): number;
  /** Put this layout offset at the top of the view. */
  scrollTo(offset: number): void;
}

/**
 * Scrolling over `total` pixels of layout in `container`, however large the
 * total. While the content fits the limit this is plain scrolling. Beyond
 * it, the wheel and keys still move the view pixel for pixel, and the
 * scroll bar still spans the whole document: a small movement leaves the
 * shift alone, a jump (dragging the bar) lands in proportion, and once
 * scrolling pauses the bar is put back where the view is in the document.
 */
export function useLongScroll(
  container: HTMLElement | null,
  total: number,
  /** Told the layout offset at the top of the view each time it changes. */
  onMove?: (offset: number) => void,
): LongScroll {
  const [shift, setShift] = useState(0);
  const state = useRef({ shift: 0, last: 0, timer: 0 });
  const moved = useRef(onMove);
  moved.current = onMove;
  const capped = total > MAX_SCROLL_HEIGHT;
  const height = capped ? MAX_SCROLL_HEIGHT : total;

  const scrollTo = (offset: number) => {
    if (!container) return;
    const s = state.current;
    const view = container.clientHeight;
    const furthest = Math.max(0, total - view);
    const to = Math.min(furthest, Math.max(0, offset));
    const top = capped && furthest > 0 ? Math.round((to * (height - view)) / furthest) : to;
    s.shift = capped ? to - top : 0;
    s.last = top;
    container.scrollTop = top;
    setShift(s.shift);
    moved.current?.(to);
  };

  useEffect(() => {
    const s = state.current;
    if (!container) return;
    // Back within the limit (zoomed out, or pages removed): plain scrolling again.
    if (!capped && s.shift) scrollTo(container.scrollTop + s.shift);
    const onScroll = () => {
      const top = container.scrollTop;
      if (!capped) return moved.current?.(top);
      const view = container.clientHeight;
      const by = top - s.last;
      s.last = top;
      clearTimeout(s.timer);
      if (Math.abs(by) > 2 * view) {
        // A jump: the bar's position says where in the document to be.
        scrollTo((top * (total - view)) / (height - view));
        return;
      }
      const offset = top + s.shift;
      const stuck = (top <= 0 && offset > 0) || (top >= height - view - 1 && offset < total - view - 1);
      if (stuck || offset < 0 || offset > total - view) return scrollTo(offset);
      if (by) s.timer = window.setTimeout(() => scrollTo(container.scrollTop + s.shift), 200);
      moved.current?.(offset);
    };
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      container.removeEventListener("scroll", onScroll);
      clearTimeout(s.timer);
    };
  }, [container, total, capped]); // eslint-disable-line react-hooks/exhaustive-deps

  return { height, shift, offset: () => (container ? container.scrollTop + state.current.shift : 0), scrollTo };
}
