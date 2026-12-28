import { BringToFront, Check, Crop, Download, Replace, SendToBack, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import type { ImageCrop, Matrix, PageObject } from "../../engine/edit-types";
import type { PageInfo, Point, Rect } from "../../engine/types";
import {
  center,
  croppedRect,
  cropFromHandles,
  handleCursor,
  handleDirection,
  HANDLES,
  isUpright,
  NO_CROP,
  pagePoint,
  pickObject,
  quadRect,
  resizeFromHandle,
  rotateAbout,
  translation,
  unturn,
  type Handle,
  type Side,
  type Turn,
} from "./geometry";
import "./edit.css";

/** How far the pointer must travel, in CSS pixels, before a press is a drag. */
export const DRAG_START = 3;
/** Thinnest a box is to the pointer, in CSS pixels. */
export const MIN_HIT = 6;

export const ARROWS: Record<string, Point> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

export const boxStyle = ([x0, y0, x1, y1]: Rect, page: PageInfo): CSSProperties => ({
  left: `${(x0 / page.width) * 100}%`,
  top: `${(y0 / page.height) * 100}%`,
  width: `${((x1 - x0) / page.width) * 100}%`,
  height: `${((y1 - y0) / page.height) * 100}%`,
});

/** Where the pointer is on the page. */
export function pointerOnPage(e: { clientX: number; clientY: number }, layer: Element, turn: Turn, page: PageInfo): Point {
  const box = layer.getBoundingClientRect();
  return pagePoint((e.clientX - box.left) / box.width, (e.clientY - box.top) / box.height, turn, page.width, page.height);
}

/** The eight resize handles of an outline, for the pointer only. */
export function ResizeHandles({ turn }: { turn: Turn }) {
  return (
    <>
      {HANDLES.map((handle) => {
        const [x, y] = handleDirection(handle);
        return (
          <span
            key={handle}
            data-handle={handle}
            className="edit-handle"
            aria-hidden="true"
            style={{ left: `${(x + 1) * 50}%`, top: `${(y + 1) * 50}%`, cursor: handleCursor(handle, turn) }}
          />
        );
      })}
    </>
  );
}

const SIDES: Side[] = ["left", "top", "right", "bottom"];
const SIDE_HANDLE: Record<Side, Handle> = { left: "w", top: "n", right: "e", bottom: "s" };

const KIND: Record<PageObject["kind"], string> = { image: "Image", path: "Drawing", group: "Group" };

const describe = ({ kind, bounds: [x0, y0, x1, y1] }: PageObject) =>
  kind === "image" ? `Image, ${Math.round(x1 - x0)} by ${Math.round(y1 - y0)} points` : KIND[kind];

const NOT_ALONE = "This object is part of a group. You cannot change it separately.";

type Drag = { pointer: number; object: PageObject; x: number; y: number; start: Point; moved: boolean } & (
  | { mode: "move" }
  | { mode: "resize"; handle: Handle }
  | { mode: "rotate" }
  | { mode: "crop"; side: Side; from: ImageCrop }
);

/** What the outline shows while a drag goes on. */
type Preview = { id: number; bounds?: Rect; dx?: number; dy?: number; degrees?: number };

export interface ObjectLayerProps {
  page: PageInfo;
  /** CSS pixels per point. */
  scale: number;
  /** Quarter turns clockwise the page is shown at. */
  turn?: Turn;
  objects: PageObject[];
  /** The id of the selected object. */
  selected: number | null;
  onSelect: (id: number | null) => void;
  onTransform: (object: PageObject, matrix: Matrix) => void;
  onDelete: (object: PageObject) => void;
  /** Fractions of the picture's box as it lies on the page: left is the page's left. */
  onCrop: (object: PageObject, crop: ImageCrop) => void;
  onReplace: (object: PageObject) => void;
  onSavePicture: (object: PageObject) => void;
  onOrder?: (object: PageObject, to: "front" | "back") => void;
  busy?: boolean;
}

/** Over a page: pick up its pictures and drawings to move, resize, turn, crop or delete them. */
export function ObjectLayer(props: ObjectLayerProps) {
  const { page, scale, turn = 0, objects, selected, busy = false } = props;
  const layer = useRef<HTMLDivElement>(null);
  const boxes = useRef(new Map<number, HTMLButtonElement>());
  const drag = useRef<Drag | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  /** The crop being set, while in crop mode. */
  const [crop, setCrop] = useState<ImageCrop | null>(null);

  const current = objects.find((o) => o.id === selected && o.editable) ?? null;
  const cropping = current?.kind === "image" && isUpright(current.quad) ? crop : null;

  // Another object, or the same one changed: crop mode is over.
  useEffect(() => setCrop(null), [selected, current?.key]);

  const at = (e: PointerEvent) => pointerOnPage(e, layer.current!, turn, page);

  const stop = () => {
    drag.current = null;
    setPreview(null);
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || busy || drag.current) return;
    e.preventDefault();
    const target = e.target as Element;
    const start = at(e);
    const press = { pointer: e.pointerId, x: e.clientX, y: e.clientY, start, moved: false };
    const handle = target.closest("[data-handle]")?.getAttribute("data-handle");

    if (cropping && current) {
      // Only the crop handles answer; a press elsewhere changes nothing.
      const side = SIDES.find((s) => SIDE_HANDLE[s] === handle);
      if (!side) return;
      drag.current = { ...press, object: current, mode: "crop", side, from: cropping };
      (target as HTMLElement).focus?.();
    } else if (handle && current) {
      drag.current =
        handle === "rotate"
          ? { ...press, object: current, mode: "rotate" }
          : { ...press, object: current, mode: "resize", handle: handle as Handle };
    } else {
      const hit = pickObject(objects, start, MIN_HIT / scale);
      const object = hit?.editable ? hit : null;
      props.onSelect(object?.id ?? null);
      if (!object) return void (document.activeElement as HTMLElement | null)?.blur?.();
      boxes.current.get(object.id)?.focus({ preventScroll: true });
      drag.current = { ...press, object, mode: "move" };
    }
    layer.current!.setPointerCapture(e.pointerId);
  };

  /** What the drag has come to with the pointer here: what to show, and what to ask for on release. */
  const dragged = (d: Drag, e: PointerEvent): { preview: Preview; matrix: Matrix } | null => {
    const p = at(e);
    const [dx, dy] = [p[0] - d.start[0], p[1] - d.start[1]];
    const { id, bounds } = d.object;
    if (d.mode === "move") return { preview: { id, dx, dy }, matrix: translation(dx, dy) };
    if (d.mode === "resize") {
      const corner = d.handle.length === 2;
      const next = resizeFromHandle(bounds, d.handle, dx, dy, corner && !e.shiftKey);
      return { preview: { id, bounds: next.bounds }, matrix: next.matrix };
    }
    if (d.mode === "rotate") {
      const c = center(bounds);
      const angle = (q: Point) => (Math.atan2(q[1] - c[1], q[0] - c[0]) * 180) / Math.PI;
      let degrees = ((angle(p) - angle(d.start) + 540) % 360) - 180;
      if (e.shiftKey) degrees = Math.round(degrees / 15) * 15;
      return { preview: { id, degrees }, matrix: rotateAbout(c, degrees) };
    }
    return null;
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) {
      const hit = busy || cropping ? null : pickObject(objects, at(e), MIN_HIT / scale);
      setHover(hit?.id ?? null);
      return;
    }
    if (e.pointerId !== d.pointer) return;
    d.moved ||= Math.hypot(e.clientX - d.x, e.clientY - d.y) > DRAG_START;
    if (!d.moved) return;
    if (d.mode === "crop") {
      const p = at(e);
      setCrop(cropFromHandles(d.from, d.side, p[0] - d.start[0], p[1] - d.start[1], quadRect(d.object.quad)));
    } else {
      setPreview(dragged(d, e)!.preview);
    }
  };

  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointer) return;
    stop();
    if (busy || !(d.moved || Math.hypot(e.clientX - d.x, e.clientY - d.y) > DRAG_START)) return;
    const result = dragged(d, e);
    // A drag that ends where it began, or snaps back to no turn, changes nothing.
    if (result && result.matrix.some((v, i) => Math.abs(v - [1, 0, 0, 1, 0, 0][i]) > 1e-6)) {
      props.onTransform(d.object, result.matrix);
    }
  };

  const startCrop = () => {
    if (busy || !current) return;
    setHover(null);
    setCrop(NO_CROP);
  };

  const endCrop = (keep: boolean) => {
    if (keep && busy) return;
    if (keep && current && cropping && SIDES.some((s) => cropping[s] > 1e-6)) props.onCrop(current, cropping);
    stop();
    setCrop(null);
    if (current) boxes.current.get(current.id)?.focus({ preventScroll: true });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!current || e.ctrlKey || e.metaKey) return;
    const onButton = !!(e.target as Element).closest(".edit-bar button");
    const arrow = ARROWS[e.key];
    const handled = () => {
      e.preventDefault();
      e.stopPropagation();
    };

    if (e.key === "Escape") {
      handled();
      if (cropping) endCrop(false);
      else if (drag.current) stop();
      else props.onSelect(null);
      return;
    }
    // The bar's own buttons take Enter and Space themselves.
    if (onButton && (e.key === "Enter" || e.key === " ")) return void e.stopPropagation();

    if (cropping) {
      if (e.key === "Enter") {
        handled();
        endCrop(true);
      } else if (arrow) {
        handled();
        const name = (e.target as Element).getAttribute("data-handle");
        const side = SIDES.find((s) => SIDE_HANDLE[s] === name);
        const step = e.shiftKey ? 10 : 1;
        const [dx, dy] = unturn(arrow, turn);
        if (side && !busy) setCrop(cropFromHandles(cropping, side, dx * step, dy * step, quadRect(current.quad)));
      } else if (e.key === "Delete" || e.key === "Backspace") {
        handled();
      }
      return;
    }

    if (arrow) {
      handled();
      if (busy || drag.current) return;
      const step = e.shiftKey ? 10 : 1;
      const [dx, dy] = unturn(arrow, turn);
      if (!e.altKey) return props.onTransform(current, translation(dx * step, dy * step));
      const next = resizeFromHandle(current.bounds, "se", dx * step, dy * step, false);
      if (next.bounds.some((v, i) => Math.abs(v - current.bounds[i]) > 1e-6)) props.onTransform(current, next.matrix);
    } else if (e.key === "Delete" || e.key === "Backspace") {
      handled();
      if (!busy && !drag.current && !e.repeat) props.onDelete(current);
    }
  };

  // The outline follows what is being dragged, else what is selected.
  const shown = preview ? (objects.find((o) => o.id === preview.id) ?? current) : current;

  const hovered = objects.find((o) => o.id === hover);

  return (
    <div
      ref={layer}
      className={`edit-layer object-layer${busy ? " busy" : ""}${hovered?.editable ? " over" : ""}`}
      title={hovered && !hovered.editable ? NOT_ALONE : undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={stop}
      onLostPointerCapture={stop}
      onPointerLeave={() => setHover(null)}
      onKeyDown={onKeyDown}
    >
      {objects.map((o) => (
        <button
          key={o.id}
          ref={(el) => {
            if (el) boxes.current.set(o.id, el);
            else boxes.current.delete(o.id);
          }}
          type="button"
          className={`edit-box${o.editable ? "" : " fixed"}${o.id === hover && o.id !== current?.id ? " hover" : ""}`}
          style={boxStyle(o.bounds, page)}
          aria-label={describe(o)}
          aria-pressed={o.editable ? o.id === current?.id : undefined}
          aria-disabled={!o.editable || busy || undefined}
          title={o.editable ? undefined : NOT_ALONE}
          tabIndex={o.editable ? 0 : -1}
          // Pointer presses are the layer's; this is the keyboard's Enter and Space.
          onClick={() => o.editable && !busy && props.onSelect(o.id)}
        />
      ))}

      {shown && !cropping && (
        <div
          className="edit-outline"
          style={{
            ...boxStyle(preview?.bounds ?? shown.bounds, page),
            transform: preview?.degrees
              ? `rotate(${preview.degrees}deg)`
              : preview?.dx !== undefined
                ? `translate(${preview.dx * scale}px, ${preview.dy! * scale}px)`
                : undefined,
          }}
        >
          {!busy && (
            <>
              <ResizeHandles turn={turn} />
              <RotateHandle turn={turn} />
            </>
          )}
        </div>
      )}

      {cropping && current && (
        <CropFrame
          box={quadRect(current.quad)}
          crop={cropping}
          page={page}
          turn={turn}
        />
      )}

      {current && !preview && (
        <Bar bounds={cropping ? quadRect(current.quad) : current.bounds} page={page} scale={scale} turn={turn}>
          {cropping ? (
            <>
              <button type="button" className="edit-done" disabled={busy} onClick={() => endCrop(true)}>
                <Check size={16} aria-hidden="true" /> Done
              </button>
              <Action label="Cancel crop" onClick={() => endCrop(false)}>
                <X size={16} />
              </Action>
            </>
          ) : (
            <>
              {current.kind === "image" && (
                <>
                  <Action label="Replace image" disabled={busy} onClick={() => props.onReplace(current)}>
                    <Replace size={16} />
                  </Action>
                  <Action
                    label="Crop image"
                    disabled={busy || !isUpright(current.quad)}
                    title={isUpright(current.quad) ? undefined : "You cannot crop a tilted image."}
                    onClick={startCrop}
                  >
                    <Crop size={16} />
                  </Action>
                  <Action label="Save image" disabled={busy} onClick={() => props.onSavePicture(current)}>
                    <Download size={16} />
                  </Action>
                </>
              )}
              {props.onOrder && (
                <>
                  <Action label="Bring to front" disabled={busy} onClick={() => props.onOrder!(current, "front")}>
                    <BringToFront size={16} />
                  </Action>
                  <Action label="Send to back" disabled={busy} onClick={() => props.onOrder!(current, "back")}>
                    <SendToBack size={16} />
                  </Action>
                </>
              )}
              <Action label="Delete" disabled={busy} onClick={() => props.onDelete(current)}>
                <Trash2 size={16} />
              </Action>
            </>
          )}
        </Bar>
      )}
    </div>
  );
}

/** Above the box as seen on screen, whichever way the page is turned. */
function RotateHandle({ turn }: { turn: Turn }) {
  const [x, y] = unturn([0, -1], turn);
  return (
    <span
      className="edit-rotate-arm"
      style={{ left: `${(x + 1) * 50}%`, top: `${(y + 1) * 50}%`, transform: `rotate(${-90 * turn}deg)` }}
    >
      <span data-handle="rotate" className="edit-handle rotate" aria-hidden="true" title="Drag to rotate. Hold Shift to rotate in steps of 15°." />
    </span>
  );
}

function CropFrame({ box, crop, page, turn }: { box: Rect; crop: ImageCrop; page: PageInfo; turn: Turn }) {
  const share = (v: number) => `${v * 100}%`;
  return (
    <div className="edit-crop" style={boxStyle(box, page)}>
      <div className="edit-shade" style={{ left: 0, right: 0, top: 0, height: share(crop.top) }} />
      <div className="edit-shade" style={{ left: 0, right: 0, bottom: 0, height: share(crop.bottom) }} />
      <div className="edit-shade" style={{ left: 0, width: share(crop.left), top: share(crop.top), bottom: share(crop.bottom) }} />
      <div className="edit-shade" style={{ right: 0, width: share(crop.right), top: share(crop.top), bottom: share(crop.bottom) }} />
      <div className="edit-kept" style={boxStyle(croppedRect([0, 0, page.width, page.height], crop), page)}>
        {SIDES.map((side) => {
          const handle = SIDE_HANDLE[side];
          const [x, y] = handleDirection(handle);
          return (
            <span
              key={side}
              data-handle={handle}
              className="edit-handle"
              tabIndex={0}
              // The first gets the focus, so that Enter and Escape work at once.
              ref={side === "left" ? focusOnce : undefined}
              role="slider"
              aria-label={`Crop ${side} edge, percent removed`}
              aria-orientation={x ? "horizontal" : "vertical"}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(crop[side] * 100)}
              style={{ left: `${(x + 1) * 50}%`, top: `${(y + 1) * 50}%`, cursor: handleCursor(handle, turn) }}
            />
          );
        })}
      </div>
    </div>
  );
}

const focused = new WeakSet<Element>();
/** Focus an element when it first appears, and not again on later renders. */
function focusOnce(el: HTMLElement | null) {
  if (!el || focused.has(el)) return;
  focused.add(el);
  el.focus({ preventScroll: true });
}

/** Room the bar needs beside a box, in CSS pixels. */
const BAR_ROOM = 48;

/** The floating bar: under the box, or over it, or inside it where the page leaves no room. */
function Bar({ bounds, page, scale, turn, children }: { bounds: Rect; page: PageInfo; scale: number; turn: Turn; children: ReactNode }) {
  const [x0, y0, x1, y1] = bounds;
  const [cx, cy] = center(bounds);
  /** The middle of the box's edge on a side of the screen, and the room between it and the page's edge. */
  const edge = (down: 1 | -1) => {
    const [dx, dy] = unturn([0, down], turn);
    const point: Point = [dx ? (dx > 0 ? x1 : x0) : cx, dy ? (dy > 0 ? y1 : y0) : cy];
    const room = dx ? (dx > 0 ? page.width - point[0] : point[0]) : dy > 0 ? page.height - point[1] : point[1];
    return { point, room: room * scale };
  };
  const below = edge(1);
  const above = edge(-1);
  // Over the box it has to clear the rotate handle as well.
  const [point, shift] =
    below.room >= BAR_ROOM
      ? [below.point, "8px"]
      : above.room >= BAR_ROOM + 32
        ? [above.point, "calc(-100% - 40px)"]
        : [below.point, "calc(-100% - 12px)"];
  return (
    <div
      className="edit-bar"
      role="toolbar"
      aria-label="Selected object"
      style={{
        left: `${(point[0] / page.width) * 100}%`,
        top: `${(point[1] / page.height) * 100}%`,
        transform: `rotate(${-90 * turn}deg) translate(-50%, ${shift})`,
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onPointerMove={(e) => e.stopPropagation()}
    >
      {children}
    </div>
  );
}

function Action({ label, title, disabled, onClick, children }: { label: string; title?: string; disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" aria-label={label} title={title ?? label} disabled={disabled} onClick={onClick}>
      {children}
    </button>
  );
}
