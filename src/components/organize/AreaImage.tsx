import { useEffect, useRef, useState } from "react";
import type { PageArea } from "../../engine/collate";
import type { EngineClient } from "../../engine/client";
import type { PageInfo } from "../../engine/types";

/** The largest size an area is shown at, in CSS pixels. */
const WIDE = 260;
const HIGH = 60;

/** A small image of one area of a page. It is drawn when it first comes near the view. */
export function AreaImage({ engine, index, page, area }: { engine: EngineClient; index: number; page: PageInfo; area: PageArea }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [near, setNear] = useState(false);
  const [left, top, right, bottom] = area;
  const scale = Math.min(WIDE / ((right - left) * page.width), HIGH / ((bottom - top) * page.height), 4);
  const width = (right - left) * page.width * scale;
  const height = (bottom - top) * page.height * scale;

  useEffect(() => {
    const target = canvas.current;
    if (near || !target) return;
    const watch = new IntersectionObserver((seen) => seen.some((e) => e.isIntersecting) && setNear(true), { rootMargin: "200px" });
    watch.observe(target);
    return () => watch.disconnect();
  }, [near]);

  useEffect(() => {
    if (!near) return;
    const abort = new AbortController();
    const pixels = scale * (window.devicePixelRatio || 1);
    const [w, h] = [Math.max(1, Math.round(page.width * pixels)), Math.max(1, Math.round(page.height * pixels))];
    const part: [number, number, number, number] = [Math.floor(left * w), Math.floor(top * h), Math.ceil(right * w), Math.ceil(bottom * h)];
    engine
      .render(index, pixels, page, abort.signal, part)
      .then((picture) => {
        const target = canvas.current;
        const context = target?.getContext("2d");
        if (picture && target && context && !abort.signal.aborted) {
          target.width = part[2] - part[0];
          target.height = part[3] - part[1];
          for (const strip of picture.strips) {
            if (strip.bitmap) context.drawImage(strip.bitmap, strip.left - part[0], strip.top - part[1]);
            else if (strip.pixels) context.putImageData(new ImageData(new Uint8ClampedArray(strip.pixels), strip.width, strip.height), strip.left - part[0], strip.top - part[1]);
          }
        }
        picture?.strips.forEach((strip) => strip.bitmap?.close());
      })
      // The row still shows the number; only its image is missing.
      .catch(() => undefined);
    return () => abort.abort();
  }, [near, engine, index, page, scale, left, top, right, bottom]);

  return <canvas ref={canvas} className="collate-area-image" role="img" aria-label={`Page number area of page ${index + 1}`} style={{ width, height }} />;
}
