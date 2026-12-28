import { useEffect, useRef, useState, type ReactNode } from "react";
import type { EngineClient } from "../../engine/client";
import type { PageInfo } from "../../engine/types";
import "./organize.css";

/** How large a page can be shown inside a box, in CSS pixels per point. */
export const fitScale = (page: PageInfo, maxWidth: number, maxHeight: number) =>
  Math.min(maxWidth / page.width, maxHeight / page.height);

interface Props {
  engine: EngineClient;
  /** Zero-based page number. */
  index: number;
  page: PageInfo;
  /** CSS pixels per point. */
  scale: number;
  /** Drawn over the picture, in the same box. */
  children?: ReactNode;
}

/** A picture of one page, for preview only. */
export function PagePicture({ engine, index, page, scale, children }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<"drawing" | "drawn" | "failed">("drawing");
  const { width, height } = page;

  useEffect(() => {
    const abort = new AbortController();
    setState("drawing");
    const pixels = scale * (window.devicePixelRatio || 1);
    engine
      .render(index, pixels, { width, height }, abort.signal)
      .then((picture) => {
        const target = canvas.current;
        const context = target?.getContext("2d");
        if (!picture || abort.signal.aborted || !target || !context) {
          picture?.strips.forEach((strip) => strip.bitmap?.close());
          return;
        }
        const [left, top, right, bottom] = picture.area;
        target.width = right - left;
        target.height = bottom - top;
        for (const strip of picture.strips) {
          if (strip.bitmap) {
            context.drawImage(strip.bitmap, strip.left - left, strip.top - top);
            strip.bitmap.close();
          } else if (strip.pixels) {
            const image = new ImageData(new Uint8ClampedArray(strip.pixels), strip.width, strip.height);
            context.putImageData(image, strip.left - left, strip.top - top);
          }
        }
        setState("drawn");
      })
      .catch(() => {
        if (!abort.signal.aborted) setState("failed");
      });
    return () => abort.abort();
  }, [engine, index, width, height, scale]);

  return (
    <div className="organize-page" style={{ width: width * scale, height: height * scale }}>
      <canvas ref={canvas} role="img" aria-label={`Page ${index + 1}`} />
      {state === "failed" && <span className="organize-page-note">The program cannot draw the page.</span>}
      {children}
    </div>
  );
}
