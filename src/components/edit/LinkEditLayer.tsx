import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { EditableLink } from "../../engine/edit-types";
import type { PageInfo, Point, Rect } from "../../engine/types";
import { pickObject, rectFrom, resizeFromHandle, shorten, unturn, type Handle, type Turn } from "./geometry";
import { ARROWS, boxStyle, DRAG_START, MIN_HIT, pointerOnPage, ResizeHandles } from "./ObjectLayer";
import "./edit.css";

/** Smallest width and height of a new link, in points. */
const MIN_NEW = 4;
const LABEL_LENGTH = 40;

type Drag = { pointer: number; x: number; y: number; start: Point; moved: boolean } & (
  | { mode: "create" }
  | { mode: "move"; link: EditableLink }
  | { mode: "resize"; link: EditableLink; handle: Handle }
);

export interface LinkEditLayerProps {
  page: PageInfo;
  /** CSS pixels per point. */
  scale: number;
  /** Quarter turns clockwise the page is shown at. */
  turn?: Turn;
  links: EditableLink[];
  selected: number | null;
  onSelect: (id: number | null) => void;
  /** A rectangle has been dragged out on empty page. */
  onCreate: (bounds: Rect) => void;
  /** A link has been moved or resized. */
  onChange: (link: EditableLink, bounds: Rect) => void;
  /** Where a link leads is to be changed. */
  onEdit: (link: EditableLink) => void;
  onDelete: (link: EditableLink) => void;
  busy?: boolean;
}

const leadsTo = (link: EditableLink) => (link.page !== null ? `Page ${link.page + 1}` : link.uri || "No destination");

const describe = (link: EditableLink) =>
  link.page !== null ? `Link to page ${link.page + 1}` : link.uri ? `Link to ${link.uri}` : "Link with no destination";

/** Over a page: draw, move, resize and delete its links. */
export function LinkEditLayer(props: LinkEditLayerProps) {
  const { page, scale, turn = 0, links, selected, busy = false } = props;
  const layer = useRef<HTMLDivElement>(null);
  const boxes = useRef(new Map<number, HTMLButtonElement>());
  const drag = useRef<Drag | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  /** The rectangle being dragged: of a link (by id), or a new one (null). */
  const [preview, setPreview] = useState<{ id: number | null; bounds: Rect } | null>(null);

  const current = links.find((l) => l.id === selected) ?? null;

  const at = (e: { clientX: number; clientY: number }) => pointerOnPage(e, layer.current!, turn, page);
  const pick = (p: Point) => pickObject(links, p, MIN_HIT / scale);
  const onPage = ([x, y]: Point): Point => [Math.min(page.width, Math.max(0, x)), Math.min(page.height, Math.max(0, y))];

  const stop = () => {
    drag.current = null;
    setPreview(null);
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || busy || drag.current) return;
    e.preventDefault();
    const start = at(e);
    const press = { pointer: e.pointerId, x: e.clientX, y: e.clientY, start, moved: false };
    const handle = (e.target as Element).closest("[data-handle]")?.getAttribute("data-handle");
    if (handle && current) {
      drag.current = { ...press, mode: "resize", link: current, handle: handle as Handle };
    } else {
      const link = pick(start);
      props.onSelect(link?.id ?? null);
      if (link) {
        boxes.current.get(link.id)?.focus({ preventScroll: true });
        drag.current = { ...press, mode: "move", link };
      } else {
        (document.activeElement as HTMLElement | null)?.blur?.();
        drag.current = { ...press, mode: "create" };
      }
    }
    layer.current!.setPointerCapture(e.pointerId);
  };

  const dragged = (d: Drag, e: PointerEvent): Rect => {
    const p = at(e);
    const [dx, dy] = [p[0] - d.start[0], p[1] - d.start[1]];
    if (d.mode === "create") return rectFrom(onPage(d.start), onPage(p));
    const [x0, y0, x1, y1] = d.link.bounds;
    if (d.mode === "move") return [x0 + dx, y0 + dy, x1 + dx, y1 + dy];
    return resizeFromHandle(d.link.bounds, d.handle, dx, dy, false).bounds;
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return setHover(busy ? null : (pick(at(e))?.id ?? null));
    if (e.pointerId !== d.pointer) return;
    d.moved ||= Math.hypot(e.clientX - d.x, e.clientY - d.y) > DRAG_START;
    if (d.moved) setPreview({ id: d.mode === "create" ? null : d.link.id, bounds: dragged(d, e) });
  };

  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointer) return;
    stop();
    if (busy || !(d.moved || Math.hypot(e.clientX - d.x, e.clientY - d.y) > DRAG_START)) return;
    const bounds = dragged(d, e);
    if (d.mode === "create") {
      if (bounds[2] - bounds[0] >= MIN_NEW && bounds[3] - bounds[1] >= MIN_NEW) props.onCreate(bounds);
    } else if (bounds.some((v, i) => Math.abs(v - d.link.bounds[i]) > 1e-6)) {
      props.onChange(d.link, bounds);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey) return;
    const handled = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (e.key === "Escape") {
      if (drag.current) {
        handled();
        stop();
      } else if (current) {
        handled();
        props.onSelect(null);
      }
      return;
    }
    if (!current) return;
    const arrow = ARROWS[e.key];
    if (e.key === "Enter") {
      // On another link's box, Enter is left to select that one.
      if (e.target !== boxes.current.get(current.id)) return void e.stopPropagation();
      handled();
      if (!busy && !e.repeat) props.onEdit(current);
    } else if (arrow) {
      handled();
      if (busy || drag.current) return;
      const step = e.shiftKey ? 10 : 1;
      const [dx, dy] = unturn(arrow, turn).map((v) => v * step);
      const [x0, y0, x1, y1] = current.bounds;
      const bounds: Rect = e.altKey
        ? resizeFromHandle(current.bounds, "se", dx, dy, false).bounds
        : [x0 + dx, y0 + dy, x1 + dx, y1 + dy];
      if (bounds.some((v, i) => Math.abs(v - current.bounds[i]) > 1e-6)) props.onChange(current, bounds);
    } else if (e.key === "Delete" || e.key === "Backspace") {
      handled();
      if (!busy && !drag.current && !e.repeat) props.onDelete(current);
    }
  };

  const boundsOf = (link: EditableLink) => (preview?.id === link.id ? preview.bounds : link.bounds);
  const outlined = preview && preview.id !== null ? (links.find((l) => l.id === preview.id) ?? current) : current;

  return (
    <div
      ref={layer}
      className={`edit-layer link-edit-layer${busy ? " busy" : ""}${hover !== null ? " over" : ""}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={stop}
      onLostPointerCapture={stop}
      onPointerLeave={() => setHover(null)}
      onDoubleClick={(e) => {
        const link = busy ? null : pick(at(e));
        if (link) props.onEdit(link);
      }}
      onKeyDown={onKeyDown}
    >
      {links.map((link) => (
        <button
          key={link.id}
          ref={(el) => {
            if (el) boxes.current.set(link.id, el);
            else boxes.current.delete(link.id);
          }}
          type="button"
          className={`edit-box link${link.id === hover ? " hover" : ""}`}
          style={boxStyle(boundsOf(link), page)}
          aria-label={describe(link)}
          aria-pressed={link.id === selected}
          aria-disabled={busy || undefined}
          onClick={() => !busy && props.onSelect(link.id)}
        >
          <span className="edit-label" style={{ transform: turn ? `rotate(${-90 * turn}deg)` : undefined }}>
            {shorten(leadsTo(link), LABEL_LENGTH)}
          </span>
        </button>
      ))}

      {outlined && (
        <div className="edit-outline" style={boxStyle(boundsOf(outlined), page)}>
          {!busy && <ResizeHandles turn={turn} />}
        </div>
      )}

      {preview && preview.id === null && <div className="edit-outline new" style={boxStyle(preview.bounds, page)} />}
    </div>
  );
}
