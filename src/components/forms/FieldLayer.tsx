import {
  AlignCenterHorizontal,
  AlignCenterVertical,
  AlignEndHorizontal,
  AlignEndVertical,
  AlignHorizontalDistributeCenter,
  AlignStartHorizontal,
  AlignStartVertical,
  AlignVerticalDistributeCenter,
  Check,
  CircleDot,
  Copy,
  List,
  Maximize2,
  MoveHorizontal,
  MoveVertical,
  RectangleHorizontal,
  Settings2,
  Signature,
  SquareCheck,
  SquareChevronDown,
  Trash2,
  Type,
  X,
} from "lucide-react";
import { useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import type { FieldProposal, FieldType, FormField } from "../../engine/form-types";
import type { PageInfo, Point, Rect } from "../../engine/types";
import { center, pickObject, rectFrom, unturn, type Handle, type Turn } from "../edit/geometry";
import { ARROWS, boxStyle, DRAG_START, MIN_HIT, pointerOnPage, ResizeHandles } from "../edit/ObjectLayer";
import {
  align,
  changed,
  clampInside,
  clampShift,
  defaultBounds,
  distribute,
  moveBy,
  newBounds,
  resizeField,
  rubberBand,
  sameSize,
  snap,
  snapResize,
  toggled,
  union,
  type Alignment,
  type Direction,
  type Guide,
  type Placed,
} from "./layout";
import "../edit/edit.css";
import "./forms.css";

/** How near, in CSS pixels, an edge has to be to snap. */
const SNAP = 4;
/** How far a copy made with the keyboard lands from what it copies, in points. */
const DUPLICATE_OFFSET: Point = [10, 10];

export const FIELD_NAMES: Record<FieldType, string> = {
  text: "Text field",
  checkbox: "Check box",
  radio: "Radio button",
  combo: "Drop-down list",
  list: "List box",
  button: "Button",
  signature: "Signature field",
};

export const FIELD_ICONS: Record<FieldType, typeof Type> = {
  text: Type,
  checkbox: SquareCheck,
  radio: CircleDot,
  combo: SquareChevronDown,
  list: List,
  button: RectangleHorizontal,
  signature: Signature,
};

export interface FieldLayerProps {
  page: PageInfo;
  /** CSS pixels per point. */
  scale: number;
  /** Quarter turns clockwise the page is shown at. */
  turn?: Turn;
  fields: FormField[];
  /** Widget ids, the last being the primary. */
  selected: number[];
  onSelect: (ids: number[]) => void;
  /** The kind of field the next drag or click makes; null when just arranging. */
  adding: FieldType | null;
  onCreate: (type: FieldType, bounds: Rect) => void;
  /** Escape while `adding`. */
  onCreateCancel?: () => void;
  /** After a move, resize or alignment, all the fields that changed at once. */
  onChange: (changes: { id: number; bounds: Rect }[]) => void;
  onEdit: (field: FormField) => void;
  onDelete: (ids: number[]) => void;
  onDuplicate?: (ids: number[], offset: Point) => void;
  /** Places found that are not yet fields. */
  proposals?: FieldProposal[];
  onAcceptProposal?: (index: number) => void;
  onRejectProposal?: (index: number) => void;
  /** Number each field with its place in the tab order. */
  showOrder?: boolean;
  busy?: boolean;
}

type Drag = { pointer: number; x: number; y: number; start: Point; moved: boolean } & (
  | { mode: "create"; type: FieldType }
  | { mode: "band"; keep: number[] }
  /** `click` is the selection to leave if the press turns out not to be a drag. */
  | { mode: "move"; ids: number[]; click: number[] | null }
  | { mode: "resize"; field: FormField; handle: Handle }
);

interface Preview {
  /** The fields being moved or resized, where they would go. */
  fields: Placed[];
  /** A new field or a rubber band. */
  rect: Rect | null;
  guides: Guide[];
  copying: boolean;
}

/** A box's contents, upright on screen however the page is turned. */
function Upright({ bounds, scale, turn, children }: { bounds: Rect; scale: number; turn: Turn; children: ReactNode }) {
  const w = (bounds[2] - bounds[0]) * scale;
  const h = (bounds[3] - bounds[1]) * scale;
  return (
    <span
      className="field-content"
      style={{
        width: turn % 2 ? h : w,
        height: turn % 2 ? w : h,
        transform: `translate(-50%, -50%) rotate(${-90 * turn}deg)`,
      }}
    >
      {children}
    </span>
  );
}

const describe = (field: FormField, selected: boolean) =>
  [
    `${FIELD_NAMES[field.type]} ${field.name}`,
    field.required && "required",
    field.visibility === "hidden" && "hidden",
    selected && "selected",
  ]
    .filter(Boolean)
    .join(", ");

/** Which way on the page each command goes, for the way it is seen on screen. */
const SIDES: Record<"left" | "right" | "top" | "bottom", Point> = { left: [-1, 0], right: [1, 0], top: [0, -1], bottom: [0, 1] };

function onPageSide(how: Alignment, turn: Turn): Alignment {
  if (how === "center" || how === "middle") return turn % 2 ? (how === "center" ? "middle" : "center") : how;
  const [x, y] = unturn(SIDES[how], turn);
  return x ? (x < 0 ? "left" : "right") : y < 0 ? "top" : "bottom";
}

const ALIGNMENTS: [Alignment, string, typeof Type][] = [
  ["left", "Align left", AlignStartVertical],
  ["center", "Align centers", AlignCenterVertical],
  ["right", "Align right", AlignEndVertical],
  ["top", "Align top", AlignStartHorizontal],
  ["middle", "Align middles", AlignCenterHorizontal],
  ["bottom", "Align bottom", AlignEndHorizontal],
];

/** Room the bar needs under a box, in CSS pixels. */
const BAR_ROOM = 84;

/** Over a page: make, select, move, resize and delete its form fields. */
export function FieldLayer(props: FieldLayerProps) {
  const { page, scale, turn = 0, fields, adding, proposals, showOrder = false, busy = false } = props;
  const layer = useRef<HTMLDivElement>(null);
  const boxes = useRef(new Map<number, HTMLButtonElement>());
  const drag = useRef<Drag | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  /** Where the pointer is on empty page while adding: a ghost of the new field goes there. */
  const [ghost, setGhost] = useState<Point | null>(null);

  const byId = new Map(fields.map((f) => [f.id, f]));
  const selected = props.selected.filter((id) => byId.has(id));
  const chosen = selected.map((id) => byId.get(id)!);
  const primary = chosen.length ? chosen[chosen.length - 1] : null;
  const ordered = [...fields].sort((a, b) => a.tabIndex - b.tabIndex || a.id - b.id);
  /** The one box the Tab key comes into the layer by. */
  const tabStop = primary?.id ?? ordered[0]?.id;

  const at = (e: { clientX: number; clientY: number }) => pointerOnPage(e, layer.current!, turn, page);
  const pick = (p: Point) => pickObject(fields, p, MIN_HIT / scale);
  const onPage = ([x, y]: Point): Point => [Math.min(page.width, Math.max(0, x)), Math.min(page.height, Math.max(0, y))];
  const focusBox = (id: number) => boxes.current.get(id)?.focus({ preventScroll: true });
  const focusLayer = () => layer.current?.focus({ preventScroll: true });

  const stop = () => {
    drag.current = null;
    setPreview(null);
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || busy || drag.current) return;
    e.preventDefault();
    const start = at(e);
    const press = { pointer: e.pointerId, x: e.clientX, y: e.clientY, start, moved: false };
    const extend = e.shiftKey || e.ctrlKey || e.metaKey;
    const handle = (e.target as Element).closest("[data-handle]")?.getAttribute("data-handle");
    const field = handle ? null : pick(start);
    setGhost(null);
    if (handle && primary) {
      focusBox(primary.id);
      drag.current = { ...press, mode: "resize", field: primary, handle: handle as Handle };
    } else if (field) {
      focusBox(field.id);
      const was = selected.includes(field.id);
      let ids = selected;
      // Taking one out of the selection waits for the release: Ctrl may be starting a copy.
      const click = was ? (extend ? toggled(selected, field.id) : [field.id]) : null;
      if (!was) {
        ids = extend ? [...selected, field.id] : [field.id];
        props.onSelect(ids);
      }
      drag.current = { ...press, mode: "move", ids, click };
    } else {
      focusLayer();
      drag.current = adding ? { ...press, mode: "create", type: adding } : { ...press, mode: "band", keep: extend ? selected : [] };
    }
    layer.current!.setPointerCapture(e.pointerId);
  };

  /** What the drag comes to with the pointer where it is. */
  const dragged = (d: Drag, e: PointerEvent): Preview => {
    const p = at(e);
    let [dx, dy] = [p[0] - d.start[0], p[1] - d.start[1]];
    const none: Preview = { fields: [], rect: null, guides: [], copying: false };
    if (d.mode === "create") return { ...none, rect: newBounds(rectFrom(onPage(d.start), onPage(p)), page) };
    if (d.mode === "band") return { ...none, rect: rectFrom(onPage(d.start), onPage(p)) };
    const tolerance = SNAP / scale;
    if (d.mode === "resize") {
      const others = fields.filter((f) => f.id !== d.field.id).map((f) => f.bounds);
      let bounds = resizeField(d.field.bounds, d.handle, dx, dy, page);
      let guides: Guide[] = [];
      if (!e.altKey) {
        const s = snapResize(bounds, d.handle, others, tolerance);
        bounds = resizeField(bounds, d.handle, s.dx, s.dy, page);
        guides = s.guides;
      }
      return { ...none, fields: [{ id: d.field.id, bounds }], guides };
    }
    const moving = fields.filter((f) => d.ids.includes(f.id));
    if (!moving.length) return none;
    const rects = moving.map((f) => f.bounds);
    const copying = !!props.onDuplicate && (e.ctrlKey || e.metaKey);
    [dx, dy] = clampShift(rects, dx, dy, page);
    let guides: Guide[] = [];
    if (!e.altKey) {
      const [x0, y0, x1, y1] = union(rects);
      // A copy may also line up with what it was copied from.
      const others = fields.filter((f) => copying || !d.ids.includes(f.id)).map((f) => f.bounds);
      const s = snap([x0 + dx, y0 + dy, x1 + dx, y1 + dy], others, tolerance);
      const [sx, sy] = clampShift(rects, dx + s.dx, dy + s.dy, page);
      guides = s.guides.filter((g) => Math.abs(g.axis === "x" ? sx - dx - s.dx : sy - dy - s.dy) < 1e-6);
      [dx, dy] = [sx, sy];
    }
    return { fields: moveBy(moving, dx, dy), rect: null, guides, copying };
  };

  const travelled = (d: Drag, e: PointerEvent) => d.moved || Math.hypot(e.clientX - d.x, e.clientY - d.y) > DRAG_START;

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) {
      const p = at(e);
      const over = busy ? null : (pick(p)?.id ?? null);
      setHover(over);
      const control = (e.target as Element).closest("button:not(.field-box), [data-handle]");
      setGhost(adding && !busy && over === null && !control ? p : null);
      return;
    }
    if (e.pointerId !== d.pointer) return;
    d.moved = travelled(d, e);
    if (d.moved) setPreview(dragged(d, e));
  };

  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointer) return;
    const moved = travelled(d, e);
    stop();
    if (busy) return;
    if (!moved) {
      if (d.mode === "create") props.onCreate(d.type, defaultBounds(d.type, onPage(d.start), page));
      else if (d.mode === "band") {
        if (!d.keep.length && selected.length) props.onSelect([]);
      } else if (d.mode === "move" && d.click) props.onSelect(d.click);
      return;
    }
    const result = dragged(d, e);
    if (d.mode === "create") props.onCreate(d.type, result.rect!);
    else if (d.mode === "band") {
      const hit = rubberBand(fields, result.rect!);
      props.onSelect([...d.keep.filter((id) => !hit.includes(id)), ...hit]);
    } else {
      const changes = changed(fields, result.fields);
      if (!changes.length) return;
      if (result.copying && d.mode === "move") {
        const first = changes[0];
        const from = byId.get(first.id)!.bounds;
        props.onDuplicate!(d.ids, [first.bounds[0] - from[0], first.bounds[1] - from[1]]);
      } else props.onChange(changes);
    }
  };

  const remove = () => {
    focusLayer();
    props.onDelete(selected);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const handled = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (e.ctrlKey || e.metaKey) {
      if (e.altKey || e.shiftKey) return;
      const key = e.key.toLowerCase();
      if (key === "a" && fields.length) {
        handled();
        const ids = ordered.map((f) => f.id);
        props.onSelect(primary ? [...ids.filter((id) => id !== primary.id), primary.id] : ids);
      } else if (key === "d" && primary && props.onDuplicate) {
        handled();
        if (!busy && !drag.current && !e.repeat) props.onDuplicate(selected, DUPLICATE_OFFSET);
      }
      return;
    }
    if (e.key === "Escape") {
      if (drag.current) {
        handled();
        stop();
      } else if (adding && props.onCreateCancel) {
        handled();
        setGhost(null);
        props.onCreateCancel();
      } else if (primary) {
        handled();
        focusLayer();
        props.onSelect([]);
      }
      return;
    }
    const target = e.target as Element;
    // The bar's and the proposals' buttons keep their own keys, away from the app.
    if (target !== layer.current && !target.classList.contains("field-box")) {
      if (e.key === "Enter" || e.key === " ") e.stopPropagation();
      return;
    }
    if (e.key === "Tab") {
      if (e.altKey || drag.current || !ordered.length) return;
      const from = ordered.findIndex((f) => f.id === primary?.id);
      const to = from < 0 ? (e.shiftKey ? ordered.length - 1 : 0) : from + (e.shiftKey ? -1 : 1);
      // Past either end the browser takes the focus on, out of the fields.
      const next = ordered[to];
      if (!next) return;
      handled();
      props.onSelect([next.id]);
      focusBox(next.id);
      return;
    }
    // On a box that is not the primary, Enter and Space press it, which selects it.
    const onOther = target !== layer.current && target !== boxes.current.get(primary?.id ?? NaN);
    if (e.key === " " || (e.key === "Enter" && onOther)) return void e.stopPropagation();
    if (!primary) return;
    const arrow = ARROWS[e.key];
    if (e.key === "Enter") {
      handled();
      if (!busy && !e.repeat) props.onEdit(primary);
    } else if (arrow) {
      handled();
      if (busy || drag.current) return;
      const step = e.shiftKey ? 10 : 1;
      let [dx, dy] = unturn(arrow, turn).map((v) => v * step);
      let next: Placed[];
      if (e.altKey) {
        next = [{ id: primary.id, bounds: resizeField(primary.bounds, "se", dx, dy, page) }];
      } else {
        [dx, dy] = clampShift(chosen.map((f) => f.bounds), dx, dy, page);
        next = moveBy(chosen, dx, dy);
      }
      const changes = changed(fields, next);
      if (changes.length) props.onChange(changes);
    } else if (e.key === "Delete" || e.key === "Backspace") {
      handled();
      if (!busy && !drag.current && !e.repeat) remove();
    }
  };

  const arrange = (next: Placed[]) => {
    const changes = changed(
      fields,
      next.map((f) => ({ id: f.id, bounds: clampInside(f.bounds, page) })),
    );
    if (changes.length) props.onChange(changes);
  };

  const spread = (seen: Direction): Direction => (turn % 2 ? (seen === "horizontal" ? "vertical" : "horizontal") : seen);
  const sized = (seen: "width" | "height" | "both") =>
    turn % 2 && seen !== "both" ? (seen === "width" ? "height" : "width") : seen;

  const previewed = new Map(preview?.fields.map((f) => [f.id, f.bounds]));
  const outline = primary ? ((!preview?.copying && previewed.get(primary.id)) || primary.bounds) : null;

  const barStyle = (): CSSProperties => {
    const bounds = union(chosen.map((f) => f.bounds));
    const [x0, y0, x1, y1] = bounds;
    const [cx, cy] = center(bounds);
    const [dx, dy] = unturn([0, 1], turn);
    const below: Point = [dx ? (dx > 0 ? x1 : x0) : cx, dy ? (dy > 0 ? y1 : y0) : cy];
    const room = dx ? (dx > 0 ? page.width - below[0] : below[0]) : dy > 0 ? page.height - below[1] : below[1];
    const [ux, uy] = unturn([0, -1], turn);
    const above: Point = [ux ? (ux > 0 ? x1 : x0) : cx, uy ? (uy > 0 ? y1 : y0) : cy];
    const under = room * scale >= BAR_ROOM;
    const [x, y] = under ? below : above;
    return {
      left: `${(x / page.width) * 100}%`,
      top: `${(y / page.height) * 100}%`,
      transform: `rotate(${-90 * turn}deg) translate(-50%, ${under ? "8px" : "calc(-100% - 8px)"})`,
    };
  };

  const action = (label: string, Icon: typeof Type, run: () => void, disabled = false) => (
    <button key={label} type="button" aria-label={label} title={label} disabled={busy || disabled} onClick={run}>
      <Icon size={16} />
    </button>
  );

  const line = ({ axis, at: value }: Guide) =>
    axis === "x" ? { left: `${(value / page.width) * 100}%` } : { top: `${(value / page.height) * 100}%` };

  const ghostBounds = adding && ghost && !busy && !preview ? defaultBounds(adding, onPage(ghost), page) : null;

  return (
    <div
      ref={layer}
      className={["edit-layer field-layer", busy && "busy", adding && "adding", hover !== null && "over"].filter(Boolean).join(" ")}
      tabIndex={-1}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={stop}
      onLostPointerCapture={stop}
      onPointerLeave={() => {
        setHover(null);
        setGhost(null);
      }}
      onDoubleClick={(e) => {
        const field = busy ? null : pick(at(e));
        if (field) props.onEdit(field);
      }}
      onKeyDown={onKeyDown}
    >
      {/* In tab order, so that the browser's own Tab leaves from the right end. */}
      {ordered.map((field) => {
        const isSelected = selected.includes(field.id);
        const Icon = FIELD_ICONS[field.type];
        return (
          <button
            key={field.id}
            ref={(el) => {
              if (el) boxes.current.set(field.id, el);
              else boxes.current.delete(field.id);
            }}
            type="button"
            className={[
              "field-box",
              `kind-${field.type}`,
              isSelected && "selected",
              field.id === hover && "hover",
              (field.visibility === "hidden" || field.visibility === "print-only") && "unseen",
            ]
              .filter(Boolean)
              .join(" ")}
            style={boxStyle(field.bounds, page)}
            tabIndex={field.id === tabStop ? 0 : -1}
            aria-label={describe(field, isSelected)}
            aria-disabled={busy || undefined}
            // The pointer goes to the layer: this is for Enter and Space, and for screen readers.
            onClick={(e) => e.detail === 0 && props.onSelect([field.id])}
          >
            <Upright bounds={field.bounds} scale={scale} turn={turn}>
              <Icon size={11} aria-hidden="true" />
              <span className="field-name">{field.name}</span>
              {field.required && (
                <span className="field-required" aria-hidden="true">
                  *
                </span>
              )}
            </Upright>
            {showOrder && (
              <span className="field-order" aria-hidden="true" style={{ transform: turn ? `rotate(${-90 * turn}deg)` : undefined }}>
                {field.tabIndex + 1}
              </span>
            )}
          </button>
        );
      })}

      {proposals?.map((proposal, i) => {
        const name = proposal.props?.name || FIELD_NAMES[proposal.type];
        return (
          <div key={i} className={`field-proposal kind-${proposal.type}`} style={boxStyle(proposal.bounds, page)} title={proposal.why}>
            <Upright bounds={proposal.bounds} scale={scale} turn={turn}>
              <span className="field-name">{name}</span>
            </Upright>
            <span
              className="field-proposal-buttons"
              style={{ transform: turn ? `rotate(${-90 * turn}deg)` : undefined }}
              onPointerDown={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                aria-label={`Accept ${name}`}
                title={`Accept: ${proposal.why}`}
                disabled={busy || !props.onAcceptProposal}
                onClick={() => {
                  focusLayer();
                  props.onAcceptProposal?.(i);
                }}
              >
                <Check size={12} />
              </button>
              <button
                type="button"
                aria-label={`Reject ${name}`}
                title="Reject"
                disabled={busy || !props.onRejectProposal}
                onClick={() => {
                  focusLayer();
                  props.onRejectProposal?.(i);
                }}
              >
                <X size={12} />
              </button>
            </span>
          </div>
        );
      })}

      {preview?.fields.map((f) => (
        <div key={f.id} className="edit-outline new" style={boxStyle(f.bounds, page)} />
      ))}

      {outline && (
        <div className="edit-outline field-primary" style={boxStyle(outline, page)}>
          {!busy && <ResizeHandles turn={turn} />}
        </div>
      )}

      {preview?.rect && (
        <div className={drag.current?.mode === "band" ? "field-band" : "edit-outline new"} style={boxStyle(preview.rect, page)} />
      )}
      {ghostBounds && <div className="field-ghost" style={boxStyle(ghostBounds, page)} />}
      {preview?.guides.map((g) => <div key={`${g.axis}${g.at}`} className={`field-guide ${g.axis}`} style={line(g)} />)}

      {primary && !preview && (
        <div
          className="edit-bar field-bar"
          role="toolbar"
          aria-label="Selected fields"
          style={barStyle()}
          onPointerDown={(e) => e.stopPropagation()}
          onPointerMove={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          {action("Properties", Settings2, () => props.onEdit(primary))}
          {props.onDuplicate && action("Duplicate", Copy, () => props.onDuplicate!(selected, DUPLICATE_OFFSET))}
          {action("Delete", Trash2, remove)}
          {chosen.length > 1 && (
            <>
              {ALIGNMENTS.map(([how, label, Icon]) =>
                action(label, Icon, () => arrange(align(chosen, onPageSide(how, turn), primary.id))),
              )}
              {action(
                "Distribute horizontally",
                AlignHorizontalDistributeCenter,
                () => arrange(distribute(chosen, spread("horizontal"))),
                chosen.length < 3,
              )}
              {action(
                "Distribute vertically",
                AlignVerticalDistributeCenter,
                () => arrange(distribute(chosen, spread("vertical"))),
                chosen.length < 3,
              )}
              {action("Same width", MoveHorizontal, () => arrange(sameSize(chosen, sized("width"), primary.id)))}
              {action("Same height", MoveVertical, () => arrange(sameSize(chosen, sized("height"), primary.id)))}
              {action("Same size", Maximize2, () => arrange(sameSize(chosen, "both", primary.id)))}
            </>
          )}
        </div>
      )}
    </div>
  );
}
