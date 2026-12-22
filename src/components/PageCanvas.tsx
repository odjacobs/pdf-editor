import { useEffect, useRef, useState, type ReactNode } from "react";
import type { EngineClient, RenderedPage } from "../engine/client";
import type { PageInfo, Rect } from "../engine/types";

/**
 * A page whose picture at the current zoom has more pixels than this is not
 * drawn whole. It gets a coarse picture of the whole page, and over that a
 * sharp one of just the part on screen, redrawn as the view moves. However
 * far the zoom goes, the work is then about one screenful.
 */
const WHOLE_LIMIT = 6_000_000;
/** Pixels in the coarse picture of such a page. */
const COARSE_PIXELS = 1_500_000;
/** How far past the screen's edges the sharp picture reaches, as a share of the screen. */
const MARGIN = 0.2;

interface Props {
  engine: EngineClient;
  index: number;
  page: PageInfo;
  /** CSS pixels per PDF point. */
  cssScale: number;
  /** Bumped whenever the document changes, to force a re-render. */
  revision: number;
  /** Scroll container, used to render only pages near the viewport. */
  root: HTMLElement | null;
  /** Quarter turns clockwise the page is shown at, for viewing only. */
  turn?: 0 | 1 | 2 | 3;
  /** Extra content drawn over the page; told whether the page is near the screen. */
  overlay?: (visible: boolean) => ReactNode;
}

function paint(el: HTMLCanvasElement, picture: RenderedPage) {
  const [left, top, right, bottom] = picture.area;
  el.width = right - left;
  el.height = bottom - top;
  const context = el.getContext("2d")!;
  for (const strip of picture.strips) {
    if (strip.bitmap) {
      context.drawImage(strip.bitmap, strip.left - left, strip.top - top);
      strip.bitmap.close();
    } else if (strip.pixels) {
      const image = new ImageData(new Uint8ClampedArray(strip.pixels), strip.width, strip.height);
      context.putImageData(image, strip.left - left, strip.top - top);
    }
  }
}

/** One page, rendered lazily when it is on or near the screen. */
export function PageCanvas({ engine, index, page, cssScale, revision, root, turn = 0, overlay }: Props) {
  const holder = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const detail = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);

  const cssWidth = Math.round(page.width * cssScale);
  const cssHeight = Math.round(page.height * cssScale);
  const scale = cssScale * window.devicePixelRatio;
  const fullPixels = page.width * page.height * scale * scale;
  const inParts = fullPixels > WHOLE_LIMIT;
  // The coarse picture is the same at every zoom, so zooming does not redraw it.
  const wholeScale = inParts ? Math.sqrt(COARSE_PIXELS / (page.width * page.height)) : scale;

  useEffect(() => {
    if (!holder.current) return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), {
      root,
      rootMargin: "600px 0px",
    });
    observer.observe(holder.current);
    return () => observer.disconnect();
  }, [root]);

  // The whole page: sharp when that is affordable, coarse otherwise.
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    if (!visible) {
      // Release the bitmap for pages far off screen.
      el.width = el.height = 0;
      return;
    }
    const abort = new AbortController();
    engine
      .render(index, wholeScale, page, abort.signal)
      .then((picture) => picture && paint(el, picture))
      .catch((err) => console.error(`Rendering page ${index + 1} failed`, err));
    return () => abort.abort();
  }, [engine, index, page.width, page.height, wholeScale, revision, visible]); // eslint-disable-line react-hooks/exhaustive-deps

  // The part on screen, sharp, for a page too large to draw whole.
  useEffect(() => {
    const el = detail.current;
    const box = holder.current;
    if (!el || !box) return;
    if (!visible || !inParts || !root) {
      el.width = el.height = 0;
      el.style.display = "none";
      return;
    }
    const width = Math.max(1, Math.round(page.width * scale));
    const height = Math.max(1, Math.round(page.height * scale));
    /** The part of the page's picture last asked for: shown, or on its way. */
    let asked: Rect | null = null;
    let abort: AbortController | null = null;
    let frame = 0;

    const update = () => {
      frame = 0;
      const pageBox = box.getBoundingClientRect();
      const view = root.getBoundingClientRect();
      // The part of the page inside the viewer, in the page's picture's pixels.
      // First as shares of the page as it sits on screen, then of the page before any turn.
      const sx0 = Math.max(0, view.left - pageBox.left) / pageBox.width;
      const sy0 = Math.max(0, view.top - pageBox.top) / pageBox.height;
      const sx1 = Math.min(pageBox.width, view.right - pageBox.left) / pageBox.width;
      const sy1 = Math.min(pageBox.height, view.bottom - pageBox.top) / pageBox.height;
      if (sx1 <= sx0 || sy1 <= sy0) return;
      const [u0, v0, u1, v1] = [
        [sx0, sy0, sx1, sy1],
        [sy0, 1 - sx1, sy1, 1 - sx0],
        [1 - sx1, 1 - sy1, 1 - sx0, 1 - sy0],
        [1 - sy1, sx0, 1 - sy0, sx1],
      ][turn];
      const [x0, y0, x1, y1] = [u0 * width, v0 * height, u1 * width, v1 * height];
      const sideways = turn % 2 === 1;
      const [kx, ky] = [width / (sideways ? pageBox.height : pageBox.width), height / (sideways ? pageBox.width : pageBox.height)];
      // Also true while that picture is still being drawn: asking again would only start the work over.
      if (asked && x0 >= asked[0] && y0 >= asked[1] && x1 <= asked[2] && y1 <= asked[3]) return;
      const [mx, my] = [(sideways ? view.height : view.width) * kx * MARGIN, (sideways ? view.width : view.height) * ky * MARGIN];
      const area: Rect = [
        Math.max(0, Math.floor(x0 - mx)),
        Math.max(0, Math.floor(y0 - my)),
        Math.min(width, Math.ceil(x1 + mx)),
        Math.min(height, Math.ceil(y1 + my)),
      ];
      abort?.abort();
      const mine = (abort = new AbortController());
      asked = area;
      engine
        .render(index, scale, page, mine.signal, area)
        .then((picture) => {
          if (!picture) return;
          paint(el, picture);
          // Placed as shares of the page, so it stays put if the page is resized under it.
          el.style.left = `${(area[0] / width) * 100}%`;
          el.style.top = `${(area[1] / height) * 100}%`;
          el.style.width = `${((area[2] - area[0]) / width) * 100}%`;
          el.style.height = `${((area[3] - area[1]) / height) * 100}%`;
          el.style.display = "block";
        })
        .catch((err) => {
          if (asked === area) asked = null;
          console.error(`Rendering page ${index + 1} failed`, err);
        });
    };
    const schedule = () => {
      frame ||= requestAnimationFrame(update);
    };
    root.addEventListener("scroll", schedule, { passive: true });
    const resize = new ResizeObserver(schedule);
    resize.observe(root);
    schedule();
    return () => {
      root.removeEventListener("scroll", schedule);
      resize.disconnect();
      cancelAnimationFrame(frame);
      abort?.abort();
    };
  }, [engine, index, page.width, page.height, cssScale, revision, visible, inParts, root, turn]); // eslint-disable-line react-hooks/exhaustive-deps

  // A turned page is the same page, drawn as ever, set on its side by the browser.
  const sideways = turn % 2 === 1;
  const moved = [``, `translate(${cssHeight}px, 0) rotate(90deg)`, `translate(${cssWidth}px, ${cssHeight}px) rotate(180deg)`, `translate(0, ${cssWidth}px) rotate(270deg)`][turn];
  return (
    <div ref={holder} className="page" style={{ width: sideways ? cssHeight : cssWidth, height: sideways ? cssWidth : cssHeight }}>
      <div className="page-face" style={{ width: cssWidth, height: cssHeight, transform: moved || undefined }}>
        <canvas ref={canvas} />
        <canvas ref={detail} className="detail" style={{ display: "none" }} />
        {overlay?.(visible)}
      </div>
    </div>
  );
}
