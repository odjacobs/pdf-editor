import { Palette, Trash2 } from "lucide-react";
import { useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import type { RedactMark } from "../../engine/protect-types";
import type { PageInfo, Point, Quad, Rect } from "../../engine/types";
import { cssColor } from "../AnnotationLayer";
import { center, isUpright, pickObject, quadRect, rectFrom, resizeFromHandle, unturn, type Handle, type Turn } from "../edit/geometry";
import { ARROWS, boxStyle, DRAG_START, MIN_HIT, pointerOnPage, ResizeHandles } from "../edit/ObjectLayer";
import { clipRect, markName, markOrder, MIN_BOX, moveRect, overlayText, rectQuad } from "./protect";
import "../edit/edit.css";
import "./protect.css";

/** Room the bar needs under a mark, in CSS pixels. */
const BAR_ROOM = 48;

export interface RedactLayerProps {
  page: PageInfo;
  /** CSS pixels per point. */
  scale: number;
  /** Quarter turns clockwise the page is shown at. */
  turn?: Turn;
  /** The marks of this page. */
  marks: RedactMark[];
  selected: number[];
  onSelect: (ids: number[]) => void;
  /** Whether dragging on empty page draws a box to mark. Otherwise empty page lets the pointer through. */
  drawing: boolean;
  onCreate: (quads: Quad[]) => void;
  /** A box mark has been moved or resized. */
  onChange: (id: number, quads: Quad[]) => void;
  onDelete: (ids: number[]) => void;
  onLook?: (ids: number[]) => void;
  busy?: boolean;
}

type Drag = { pointer: number; x: number; y: number; start: Point; moved: boolean } & (
  | { mode: "create" }
  | { mode: "move"; mark: RedactMark }
  | { mode: "resize"; mark: RedactMark; handle: Handle }
);

/** Only a single level rectangle can be moved or resized. */
const isBox = (mark: RedactMark) => mark.quads.length === 1 && isUpright(mark.quads[0]);

const points = (q: Quad) => `${q[0]},${q[1]} ${q[2]},${q[3]} ${q[6]},${q[7]} ${q[4]},${q[5]}`;

/** Over a page: draw, select, move and delete its redaction marks, and preview how they will look. */
export function RedactLayer(props: RedactLayerProps) {
  const { page, scale, turn = 0, marks, selected, drawing, busy = false } = props;
  const layer = useRef<HTMLDivElement>(null);
  const boxes = useRef(new Map<number, HTMLButtonElement>());
  const drag = useRef<Drag | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [focused, setFocused] = useState<number | null>(null);
  /** The rectangle being dragged: of a mark (by id), or a new one (null). */
  const [preview, setPreview] = useState<{ id: number | null; bounds: Rect } | null>(null);

  const ordered = markOrder(marks);
  const chosen = marks.filter((m) => selected.includes(m.id));
  /** The one selected last, which keys and handles act on. */
  const primary = marks.find((m) => m.id === selected[selected.length - 1]) ?? chosen[chosen.length - 1] ?? null;
  const tabStop = primary?.id ?? ordered[0]?.id;

  const at = (e: { clientX: number; clientY: number }) => pointerOnPage(e, layer.current!, turn, page);
  const pick = (p: Point) => {
    const areas = marks.flatMap((m) => m.quads.map((q) => ({ id: m.id, bounds: quadRect(q) })));
    const hit = pickObject(areas, p, MIN_HIT / scale);
    return hit ? (marks.find((m) => m.id === hit.id) ?? null) : null;
  };
  const onPage = ([x, y]: Point): Point => [Math.min(page.width, Math.max(0, x)), Math.min(page.height, Math.max(0, y))];
  const focusBox = (id: number) => boxes.current.get(id)?.focus({ preventScroll: true });
  const focusLayer = () => layer.current?.focus({ preventScroll: true });

  const stop = () => {
    drag.current = null;
    setPreview(null);
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || busy || drag.current) return;
    const target = e.target as Element;
    const start = at(e);
    const press = { pointer: e.pointerId, x: e.clientX, y: e.clientY, start, moved: false };
    const handle = target.closest("[data-handle]")?.getAttribute("data-handle");
    const under = target.closest("[data-mark]")?.getAttribute("data-mark");
    const mark = under ? (marks.find((m) => m.id === Number(under)) ?? null) : pick(start);
    if (!handle && !mark && !drawing) return props.onSelect([]);
    e.preventDefault();

    if (handle && primary) {
      drag.current = { ...press, mode: "resize", mark: primary, handle: handle as Handle };
    } else if (mark) {
      focusBox(mark.id);
      if (e.ctrlKey || e.metaKey || e.shiftKey) {
        props.onSelect(
          selected.includes(mark.id) ? selected.filter((id) => id !== mark.id) : [...selected, mark.id],
        );
        return;
      }
      if (!selected.includes(mark.id)) props.onSelect([mark.id]);
      else props.onSelect([...selected.filter((id) => id !== mark.id), mark.id]);
      if (!isBox(mark)) return;
      drag.current = { ...press, mode: "move", mark };
    } else {
      props.onSelect([]);
      focusLayer();
      drag.current = { ...press, mode: "create" };
    }
    // Captured by what was pressed: the layer itself may be letting the pointer through.
    target.setPointerCapture?.(e.pointerId);
  };

  const dragged = (d: Drag, e: PointerEvent): Rect => {
    const p = at(e);
    const [dx, dy] = [p[0] - d.start[0], p[1] - d.start[1]];
    if (d.mode === "create") return rectFrom(onPage(d.start), onPage(p));
    if (d.mode === "move") return moveRect(d.mark.bounds, dx, dy, page);
    return clipRect(resizeFromHandle(d.mark.bounds, d.handle, dx, dy, false).bounds, page);
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return setHover(pick(at(e))?.id ?? null);
    if (e.pointerId !== d.pointer) return;
    d.moved ||= Math.hypot(e.clientX - d.x, e.clientY - d.y) > DRAG_START;
    if (d.moved) setPreview({ id: d.mode === "create" ? null : d.mark.id, bounds: dragged(d, e) });
  };

  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointer) return;
    stop();
    if (busy || !(d.moved || Math.hypot(e.clientX - d.x, e.clientY - d.y) > DRAG_START)) return;
    const bounds = dragged(d, e);
    if (d.mode === "create") {
      if (bounds[2] - bounds[0] >= MIN_BOX && bounds[3] - bounds[1] >= MIN_BOX) props.onCreate([rectQuad(bounds)]);
    } else if (bounds.some((v, i) => Math.abs(v - d.mark.bounds[i]) > 1e-6)) {
      props.onChange(d.mark.id, [rectQuad(bounds)]);
    }
  };

  const remove = (ids: number[]) => {
    focusLayer();
    props.onDelete(ids);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const handled = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (e.ctrlKey || e.metaKey) {
      if (!e.altKey && !e.shiftKey && e.key.toLowerCase() === "a" && marks.length) {
        handled();
        props.onSelect(ordered.map((m) => m.id));
      }
      return;
    }
    if (e.key === "Escape") {
      if (drag.current) {
        handled();
        stop();
      } else if (chosen.length) {
        handled();
        focusLayer();
        props.onSelect([]);
      }
      return;
    }
    const target = e.target as Element;
    // The bar's buttons keep Enter and Space, away from the app.
    if (target.closest(".edit-bar")) {
      if (e.key === "Enter" || e.key === " ") e.stopPropagation();
      return;
    }
    if (e.key === "Tab") {
      if (e.altKey || drag.current) return;
      const from = ordered.findIndex((m) => m.id === primary?.id);
      const to = from < 0 ? (e.shiftKey ? ordered.length - 1 : 0) : from + (e.shiftKey ? -1 : 1);
      // Past either end the browser takes the focus on, out of the marks.
      const next = ordered[to];
      if (!next) return;
      handled();
      props.onSelect([next.id]);
      focusBox(next.id);
      return;
    }
    if (e.key === " ") return void e.stopPropagation();
    if (!primary) return;
    const arrow = ARROWS[e.key];
    if (e.key === "Enter") {
      // On another mark, Enter presses it, which selects it.
      if (target !== layer.current && target !== boxes.current.get(primary.id)) return void e.stopPropagation();
      if (!props.onLook) return;
      handled();
      if (!busy && !e.repeat) props.onLook(chosen.map((m) => m.id));
    } else if (arrow) {
      if (!isBox(primary)) return;
      handled();
      if (busy || drag.current) return;
      const step = e.shiftKey ? 10 : 1;
      const [dx, dy] = unturn(arrow, turn).map((v) => v * step);
      const bounds = e.altKey
        ? clipRect(resizeFromHandle(primary.bounds, "se", dx, dy, false).bounds, page)
        : moveRect(primary.bounds, dx, dy, page);
      if (bounds.some((v, i) => Math.abs(v - primary.bounds[i]) > 1e-6)) props.onChange(primary.id, [rectQuad(bounds)]);
    } else if (e.key === "Delete" || e.key === "Backspace") {
      handled();
      if (!busy && !drag.current && !e.repeat) remove(chosen.map((m) => m.id));
    }
  };

  const quadsOf = (mark: RedactMark) => (preview?.id === mark.id ? [rectQuad(preview.bounds)] : mark.quads);
  const boundsOf = (mark: RedactMark) => (preview?.id === mark.id ? preview.bounds : mark.bounds);
  const shown = marks.find((m) => m.id === (hover ?? focused)) ?? null;

  const barStyle = (): CSSProperties => {
    const all = chosen.map((m) => m.bounds);
    const bounds: Rect = [
      Math.min(...all.map((b) => b[0])),
      Math.min(...all.map((b) => b[1])),
      Math.max(...all.map((b) => b[2])),
      Math.max(...all.map((b) => b[3])),
    ];
    const [x0, y0, x1, y1] = bounds;
    const [cx, cy] = center(bounds);
    const edge = (down: 1 | -1): Point => {
      const [dx, dy] = unturn([0, down], turn);
      return [dx ? (dx > 0 ? x1 : x0) : cx, dy ? (dy > 0 ? y1 : y0) : cy];
    };
    const below = edge(1);
    const [dx, dy] = unturn([0, 1], turn);
    const room = dx ? (dx > 0 ? page.width - below[0] : below[0]) : dy > 0 ? page.height - below[1] : below[1];
    const under = room * scale >= BAR_ROOM;
    const [x, y] = under ? below : edge(-1);
    return {
      left: `${(x / page.width) * 100}%`,
      top: `${(y / page.height) * 100}%`,
      transform: `rotate(${-90 * turn}deg) translate(-50%, ${under ? "8px" : "calc(-100% - 8px)"})`,
    };
  };

  return (
    <div
      ref={layer}
      className={["edit-layer redact-layer", drawing && "drawing", busy && "busy", hover !== null && "over"].filter(Boolean).join(" ")}
      tabIndex={-1}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={stop}
      onLostPointerCapture={stop}
      onPointerOut={() => !drag.current && setHover(null)}
      onKeyDown={onKeyDown}
    >
      <svg className="redact-areas" viewBox={`0 0 ${page.width} ${page.height}`} preserveAspectRatio="none" aria-hidden="true">
        {marks.map((mark) =>
          quadsOf(mark).map((q, i) => (
            <polygon
              key={`${mark.id}-${i}`}
              data-mark={mark.id}
              className={selected.includes(mark.id) ? "selected" : undefined}
              points={points(q)}
              vectorEffect="non-scaling-stroke"
            />
          )),
        )}
      </svg>

      {shown && !preview &&
        shown.quads.map((q, i) => {
          const rect = quadRect(q);
          const [width, height] = [(rect[2] - rect[0]) * scale, (rect[3] - rect[1]) * scale];
          const size = Math.max(6, Math.min(14 * scale, height * 0.7));
          return (
            <div
              key={i}
              className="redact-look"
              aria-hidden="true"
              style={{
                ...boxStyle(rect, page),
                background: cssColor(shown.look.fill ?? [1, 1, 1]),
                color: cssColor(shown.look.overlayColor),
                fontSize: size,
              }}
            >
              {overlayText(shown.look, width, height, size)}
            </div>
          );
        })}

      {ordered.map((mark) => (
        <button
          key={mark.id}
          ref={(el) => {
            if (el) boxes.current.set(mark.id, el);
            else boxes.current.delete(mark.id);
          }}
          type="button"
          className="edit-box redact-box"
          style={boxStyle(boundsOf(mark), page)}
          tabIndex={mark.id === tabStop ? 0 : -1}
          aria-label={markName(mark)}
          aria-pressed={selected.includes(mark.id)}
          aria-disabled={busy || undefined}
          onFocus={() => setFocused(mark.id)}
          onBlur={() => setFocused(null)}
          // The pointer goes to the areas: this is for Enter and Space, and for screen readers.
          onClick={(e) => e.detail === 0 && props.onSelect([mark.id])}
        />
      ))}

      {primary && isBox(primary) && (
        <div className="edit-outline" style={boxStyle(boundsOf(primary), page)}>
          {!busy && <ResizeHandles turn={turn} />}
        </div>
      )}

      {preview && preview.id === null && <div className="edit-outline new" style={boxStyle(preview.bounds, page)} />}

      {chosen.length > 0 && !preview && (
        <div
          className="edit-bar"
          role="toolbar"
          aria-label="Selected redaction marks"
          style={barStyle()}
          onPointerDown={(e) => e.stopPropagation()}
          onPointerMove={(e) => e.stopPropagation()}
        >
          {props.onLook && (
            <button type="button" disabled={busy} onClick={() => props.onLook!(chosen.map((m) => m.id))}>
              <Palette size={16} aria-hidden="true" /> Appearance…
            </button>
          )}
          <button type="button" disabled={busy} onClick={() => remove(chosen.map((m) => m.id))}>
            <Trash2 size={16} aria-hidden="true" /> Delete
          </button>
        </div>
      )}
    </div>
  );
}
