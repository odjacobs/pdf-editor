import { useEffect, useLayoutEffect, useState } from "react";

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
export function useVisibleRange(container: HTMLElement | null, layout: Slot[]): [number, number] {
  const [range, setRange] = useState<[number, number]>([0, 0]);

  const measure = () => {
    if (!container || !layout.length) return;
    const { scrollTop, clientHeight } = container;
    const first = slotAt(layout, scrollTop - clientHeight);
    const last = slotAt(layout, scrollTop + 2 * clientHeight);
    setRange((r) => (r[0] === first && r[1] === last ? r : [first, last]));
  };

  // Before paint, so a zoom or an edit never shows a frame of the wrong pages.
  useLayoutEffect(measure, [container, layout]); // eslint-disable-line react-hooks/exhaustive-deps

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
