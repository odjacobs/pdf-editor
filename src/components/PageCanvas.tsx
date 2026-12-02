import { useEffect, useRef, useState, type ReactNode } from "react";
import type { EngineClient } from "../engine/client";
import type { PageInfo } from "../engine/types";

/** Cap on rendered pixels per page (~64 MB of RGBA) however far the zoom goes. */
const MAX_PIXELS = 16_000_000;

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
  /** Extra content drawn over the page; told whether the page is near the screen. */
  overlay?: (visible: boolean) => ReactNode;
}

/** One page, rendered lazily when it is on or near the screen. */
export function PageCanvas({ engine, index, page, cssScale, revision, root, overlay }: Props) {
  const holder = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);

  const cssWidth = Math.round(page.width * cssScale);
  const cssHeight = Math.round(page.height * cssScale);

  useEffect(() => {
    if (!holder.current) return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), {
      root,
      rootMargin: "600px 0px",
    });
    observer.observe(holder.current);
    return () => observer.disconnect();
  }, [root]);

  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    if (!visible) {
      // Release the bitmap for pages far off screen.
      el.width = el.height = 0;
      return;
    }
    const abort = new AbortController();
    let scale = cssScale * window.devicePixelRatio;
    const pixels = page.width * page.height * scale * scale;
    if (pixels > MAX_PIXELS) scale *= Math.sqrt(MAX_PIXELS / pixels);
    engine
      .render(index, scale, abort.signal)
      .then((result) => {
        if (!result) return;
        el.width = result.width;
        el.height = result.height;
        const image = new ImageData(new Uint8ClampedArray(result.pixels), result.width, result.height);
        el.getContext("2d")!.putImageData(image, 0, 0);
      })
      .catch((err) => console.error(`Rendering page ${index + 1} failed`, err));
    return () => abort.abort();
  }, [engine, index, page.width, page.height, cssScale, revision, visible]);

  return (
    <div ref={holder} className="page" style={{ width: cssWidth, height: cssHeight }}>
      <canvas ref={canvas} />
      {overlay?.(visible)}
    </div>
  );
}
