import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Button } from "@astryxdesign/core/Button";
import type { EngineClient } from "../../engine/client";
import type { Margins, PageBoxes, PageRange } from "../../engine/organize-types";
import type { PageInfo } from "../../engine/types";
import { Frame, LengthField, UnitSelect } from "./fields";
import { choiceFromRange, marginErrors, moveBox, moveEdges, resolveRanges, type Edge, type Unit } from "./helpers";
import { PageRangeField } from "./PageRangeField";
import { fitScale, PagePicture } from "./PagePicture";

export type CropResult = { margins: Margins; ranges: PageRange[] } | { removeCrop: true; ranges: PageRange[] };

export interface CropDialogProps {
  engine: EngineClient;
  pages: PageInfo[];
  /** Zero-based page being looked at. */
  current: number;
  /** The boxes of the current page. */
  boxes: PageBoxes;
  /** Margins are measured from the edges of the whole sheet, and replace any cropping there is. */
  onDone: (result: CropResult | null) => void;
}

const EDGES: { edge: Edge; label: string }[] = [
  { edge: "left", label: "Left" },
  { edge: "top", label: "Top" },
  { edge: "right", label: "Right" },
  { edge: "bottom", label: "Bottom" },
];

/** The parts of the rectangle that can be dragged: its corners and edges, and (with no edges) all of it. */
const GRIPS: Edge[][] = [["left"], ["top"], ["right"], ["bottom"], ["left", "top"], ["right", "top"], ["left", "bottom"], ["right", "bottom"]];

/** Trim the edges of pages, or take the trimming off. */
export function CropDialog({ engine, pages, current, boxes, onDone }: CropDialogProps) {
  const [margins, setMargins] = useState<Margins>(boxes.crop);
  const [unit, setUnit] = useState<Unit>("in");
  const [choice, setChoice] = useState(() => choiceFromRange({ from: current, to: current, subset: "all" }, pages.length));
  const drag = useRef<{ x: number; y: number; margins: Margins; edges: Edge[] } | null>(null);

  const { media, crop } = boxes;
  const scale = fitScale(media, 380, 440);
  const resolved = resolveRanges(choice, pages.length, current);
  const ranges = "error" in resolved ? null : resolved;
  const errors = marginErrors(margins, media);
  const valid = !!ranges && !Object.keys(errors).length;

  // What can be drawn while a field holds something that is not a number.
  const safe = Object.fromEntries(EDGES.map(({ edge }) => [edge, margins[edge] >= 0 ? margins[edge] : 0])) as unknown as Margins;

  /** Move edges inward (positive) or outward by this many points; no edges moves the whole box. */
  const nudge = (from: Margins, edges: Edge[], dx: number, dy: number) => {
    if (!edges.length) return setMargins(moveBox(from, dx, dy));
    const inward = { left: dx, right: -dx, top: dy, bottom: -dy };
    setMargins(moveEdges(from, media, Object.fromEntries(edges.map((e) => [e, inward[e]]))));
  };

  const grip = (edges: Edge[]) => ({
    onPointerDown: (e: PointerEvent<HTMLElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      e.currentTarget.focus();
      drag.current = { x: e.clientX, y: e.clientY, margins: safe, edges };
    },
    onPointerMove: (e: PointerEvent<HTMLElement>) => {
      const d = drag.current;
      if (d) nudge(d.margins, d.edges, (e.clientX - d.x) / scale, (e.clientY - d.y) / scale);
    },
    onPointerUp: () => (drag.current = null),
    onPointerCancel: () => (drag.current = null),
    onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
      const step = e.shiftKey ? 10 : 1;
      const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
      const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
      if (!dx && !dy) return;
      e.preventDefault();
      e.stopPropagation();
      nudge(safe, edges, dx, dy);
    },
  });

  const cut = crop.left + crop.top + crop.right + crop.bottom > 0;

  return (
    <Frame
      title="Crop pages"
      width={720}
      action="Crop"
      valid={valid}
      onSubmit={() => onDone({ margins, ranges: ranges! })}
      onCancel={() => onDone(null)}
      extra={<Button label="Remove crop" isDisabled={!ranges} onClick={() => onDone({ removeCrop: true, ranges: ranges! })} />}
    >
      <div className="organize-split">
        <div className="organize-stage">
          <div className="organize-sheet" style={{ width: media.width * scale, height: media.height * scale }}>
            <div className="organize-visible" style={{ left: crop.left * scale, top: crop.top * scale }}>
              <PagePicture engine={engine} index={current} page={pages[current]} scale={scale} />
            </div>
            <div
              className="organize-crop"
              style={{
                left: safe.left * scale,
                top: safe.top * scale,
                width: Math.max(0, media.width - safe.left - safe.right) * scale,
                height: Math.max(0, media.height - safe.top - safe.bottom) * scale,
              }}
              tabIndex={0}
              role="group"
              aria-label="Crop rectangle. Press the arrow keys to move it. Hold Shift to move it 10 points."
              {...grip([])}
            >
              {GRIPS.map((edges) => (
                <span
                  key={edges.join("-")}
                  className={`organize-grip-${edges.join("-")} organize-handle`}
                  // The corners are for the pointer; the four edges do the same from the keyboard.
                  {...(edges.length === 1
                    ? {
                        tabIndex: 0,
                        role: "slider",
                        "aria-label": `${edges[0]} edge: margin in points`,
                        "aria-orientation": edges[0] === "left" || edges[0] === "right" ? ("horizontal" as const) : ("vertical" as const),
                        "aria-valuemin": 0,
                        "aria-valuemax": Math.round(edges[0] === "left" || edges[0] === "right" ? media.width : media.height),
                        "aria-valuenow": Math.round(safe[edges[0]]),
                      }
                    : { "aria-hidden": true })}
                  {...grip(edges)}
                />
              ))}
            </div>
          </div>
        </div>
        <div className="organize-fields">
          <UnitSelect value={unit} onChange={setUnit} />
          <p>Type the margin to remove at each edge of the full page.</p>
          <div className="organize-pair">
            {EDGES.map(({ edge, label }) => (
              <LengthField
                key={edge}
                label={label}
                unit={unit}
                points={margins[edge]}
                error={errors[edge]}
                onChange={(value) => setMargins((m) => ({ ...m, [edge]: value }))}
              />
            ))}
          </div>
          {cut && <p>The hatched area is cropped. The preview cannot show it.</p>}
          <PageRangeField value={choice} onChange={setChoice} pageCount={pages.length} current={current} />
        </div>
      </div>
    </Frame>
  );
}
