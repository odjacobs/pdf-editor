import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import type { FieldSummary, TabOrder } from "../../engine/form-types";
import { useVisibleRange } from "../virtual";
import { FIELD_ICONS, FIELD_NAMES } from "./FieldLayer";
import { dropIndex, fieldKey, moveItem, panelRows, toggled, typeAhead, type PanelRow } from "./layout";
import "../panels/panels.css";
import "./forms.css";
import { isDeleteKey } from "../../platform/keys";

/** Height of every row, matching .panel-row. */
const ROW = 28;
/** How far the pointer goes, in pixels, before a press on a row becomes a drag. */
const DRAG_START = 5;
/** Typing pauses longer than this, in ms, start a new search. */
const TYPE_PAUSE = 700;

export interface FieldsPanelProps {
  fields: FieldSummary[];
  pageCount: number;
  selected: { page: number; ids: number[] } | null;
  /** The app scrolls there and selects. */
  onSelect: (page: number, ids: number[]) => void;
  onRename: (page: number, id: number, name: string) => void;
  onDelete: (page: number, ids: number[]) => void;
  onEdit: (page: number, id: number) => void;
  /** The page's fields in a new, manual tab order. */
  onReorder: (page: number, ids: number[]) => void;
  tabOrder: (page: number) => TabOrder | undefined;
  onTabOrder: (page: number, order: TabOrder) => void;
  calculationOrder?: string[];
  onCalculationOrder?: (names: string[]) => void;
  busy: boolean;
}

/** One row of a virtual list, as the list needs to know it. */
interface Item {
  key: string;
  /** What typing searches; null for a row it passes over. */
  name: string | null;
}

interface ListProps<T extends Item> {
  items: T[];
  label: string;
  active: string | null;
  onActive: (item: T) => void;
  /** Raised when the active row should be scrolled to. */
  reveal: number;
  multiple: boolean;
  isSelected: (item: T) => boolean;
  /** For a tree: the level of a row. Without it the list is a listbox. */
  level?: (item: T) => number;
  render: (item: T, focusList: () => void) => ReactNode;
  className: (item: T) => string;
  onClick: (item: T, e: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }) => void;
  /** Keys beyond moving about; true when taken. */
  onKey: (e: KeyboardEvent, item: T, focusList: () => void) => boolean;
  onStep: (item: T, extend: boolean) => void;
  /** Whether the row at `from` may be dragged, and whether it may land at `over`. */
  canDrag: (from: T) => boolean;
  canDrop: (from: T, over: T) => boolean;
  onDrop: (from: T, over: T, after: boolean) => void;
  /** A row that must stay in the page wherever the list is scrolled. */
  keep?: string | null;
}

/** A keyboard list in which only the rows near the visible part exist. */
function VirtualList<T extends Item>(props: ListProps<T>) {
  const { items, active, level } = props;
  const id = useId();
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  const layout = useMemo(() => items.map((_, i) => ({ top: i * ROW, height: ROW })), [items]);
  const [first, last] = useVisibleRange(panel, layout);
  const index = Math.max(0, items.findIndex((i) => i.key === active));
  const press = useRef<{ item: T; x: number; y: number; pointer: number } | null>(null);
  const [drag, setDrag] = useState<{ from: T; over: T | null; after: boolean } | null>(null);
  const typed = useRef({ text: "", at: 0 });

  const show = (row: number) => {
    if (!panel) return;
    const top = row * ROW;
    if (top < panel.scrollTop) panel.scrollTop = top;
    else if (top + ROW > panel.scrollTop + panel.clientHeight) panel.scrollTop = top + ROW - panel.clientHeight;
  };
  useEffect(() => show(index), [panel, props.reveal]); // eslint-disable-line react-hooks/exhaustive-deps

  const drawn = new Set<number>();
  for (let row = first; row <= last; row++) drawn.add(row);
  if (items.length) drawn.add(index);
  const kept = items.findIndex((i) => i.key === props.keep);
  if (kept >= 0) drawn.add(kept);

  const focusList = () => panel?.focus();

  const moveTo = (row: number, extend = false) => {
    const to = Math.min(items.length - 1, Math.max(0, row));
    props.onActive(items[to]);
    props.onStep(items[to], extend);
    show(to);
  };

  const stopDrag = () => {
    press.current = null;
    setDrag(null);
  };

  const onPointerMove = (e: PointerEvent) => {
    const start = press.current;
    if (!start || !panel || e.pointerId !== start.pointer) return;
    if (!(e.buttons & 1) || !props.canDrag(start.item)) return stopDrag();
    if (!drag) {
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < DRAG_START) return;
      panel.setPointerCapture(e.pointerId);
      panel.focus();
      props.onActive(start.item);
    }
    const box = panel.getBoundingClientRect();
    // Near an edge, the list scrolls as the pointer moves.
    if (e.clientY < box.top + ROW) panel.scrollTop -= ROW / 2;
    else if (e.clientY > box.bottom - ROW) panel.scrollTop += ROW / 2;
    const y = e.clientY - box.top + panel.scrollTop;
    const outside = e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom;
    const over = outside ? undefined : items[Math.floor(y / ROW)];
    setDrag({ from: start.item, over: over && props.canDrop(start.item, over) ? over : null, after: y % ROW >= ROW / 2 });
  };

  const onPointerUp = () => {
    if (drag?.over) props.onDrop(drag.from, drag.over, drag.after);
    stopDrag();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    // Keys typed into a row's own controls are theirs.
    if (e.target !== e.currentTarget) return;
    const handled = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (e.key === "Escape") {
      if (drag) {
        handled();
        stopDrag();
      }
      return;
    }
    const item = items[index];
    if (!item) return;
    if (props.onKey(e, item, focusList)) return handled();
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const moves: Record<string, number> = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: items.length - 1 };
    if (e.key in moves) {
      handled();
      moveTo(moves[e.key], e.shiftKey);
      return;
    }
    const now = e.timeStamp;
    const going = typed.current.text && now - typed.current.at < TYPE_PAUSE;
    if (e.key.length !== 1 || (e.key === " " && !going)) return;
    handled();
    typed.current = { text: (going ? typed.current.text : "") + e.key, at: now };
    const found = typeAhead(
      items.map((i) => i.name),
      typed.current.text,
      index,
    );
    if (found >= 0) moveTo(found);
  };

  return (
    <div
      ref={setPanel}
      className={`panel-scroll panel-tree panel-editable${drag ? " panel-dragging" : ""}`}
      role={level ? "tree" : "listbox"}
      aria-label={props.label}
      aria-multiselectable={props.multiple || undefined}
      tabIndex={0}
      aria-activedescendant={items.length ? `${id}-${items[index].key}` : undefined}
      onKeyDown={onKeyDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={stopDrag}
    >
      <div className="panel-rows" role="none" style={{ height: items.length * ROW }}>
        {/* In list order, so that a row holding the focus is never moved in the page. */}
        {[...drawn]
          .sort((a, b) => a - b)
          .map((row) => {
            const item = items[row];
            if (!item) return null;
            return (
              <div
                key={item.key}
                id={`${id}-${item.key}`}
                role={level ? "treeitem" : "option"}
                aria-level={level?.(item)}
                aria-selected={props.isSelected(item)}
                className={[
                  "panel-row",
                  props.className(item),
                  row === index && "panel-active",
                  drag?.from.key === item.key && "panel-dragged",
                  drag?.over?.key === item.key && `panel-drop-${drag.after ? "after" : "before"}`,
                ]
                  .filter(Boolean)
                  .join(" ")}
                style={{ top: row * ROW }}
                onClick={(e) => {
                  props.onActive(item);
                  props.onClick(item, e);
                }}
                onPointerDown={(e) => {
                  // Not by touch, where a drag scrolls the list.
                  if (e.button !== 0 || e.pointerType === "touch" || !props.canDrag(item)) return;
                  if ((e.target as Element).closest("input, select")) return;
                  press.current = { item, x: e.clientX, y: e.clientY, pointer: e.pointerId };
                }}
              >
                {props.render(item, focusList)}
              </div>
            );
          })}
      </div>
    </div>
  );
}

type FieldRow = PanelRow & { name: string | null };
interface CalcRow extends Item {
  name: string;
}

/** Every field of the document, by page, and the order calculated ones are worked out in. */
export function FieldsPanel(props: FieldsPanelProps) {
  const { fields, pageCount, selected, busy, calculationOrder, onCalculationOrder } = props;
  const [view, setView] = useState<"fields" | "calculation">("fields");
  const [filter, setFilter] = useState("");
  const [active, setActive] = useState<string | null>(null);
  const [calcActive, setCalcActive] = useState<string | null>(null);
  const [reveal, setReveal] = useState(0);
  const [renaming, setRenaming] = useState<{ key: string; page: number; id: number; name: string } | null>(null);
  /** Where a Shift selection runs from. */
  const anchor = useRef<string | null>(null);

  const items = useMemo<FieldRow[]>(
    () => panelRows(fields, filter, pageCount).map((r) => ({ ...r, name: r.kind === "field" ? r.field.name : null })),
    [fields, filter, pageCount],
  );
  const shown = items.reduce((n, r) => n + (r.kind === "field" ? 1 : 0), 0);
  const filtering = filter.trim() !== "";

  // A selection made elsewhere brings its primary into view.
  const primary = selected?.ids.length ? fieldKey(selected.page, selected.ids[selected.ids.length - 1]) : null;
  const [seen, setSeen] = useState<string | null>(null);
  if (primary !== seen) {
    setSeen(primary);
    if (primary) {
      setActive(primary);
      setReveal(reveal + 1);
    }
  }

  const isChosen = (r: FieldRow) => r.kind === "field" && selected?.page === r.page && selected.ids.includes(r.field.id);
  /** The fields of a page in tab order, filtered out or not. */
  const pageIds = (page: number) =>
    panelRows(fields, "", pageCount).flatMap((r) => (r.kind === "field" && r.page === page ? [r.field.id] : []));

  /** Select from the anchor to here, on one page. */
  const range = (to: FieldRow & { kind: "field" }) => {
    const ids = items.flatMap((r) => (r.kind === "field" && r.page === to.page ? [r] : []));
    const from = ids.findIndex((r) => r.key === anchor.current);
    const end = ids.findIndex((r) => r.key === to.key);
    if (from < 0) return false;
    const between = ids.slice(Math.min(from, end), Math.max(from, end) + 1).map((r) => r.field.id);
    props.onSelect(to.page, [...between.filter((i) => i !== to.field.id), to.field.id]);
    return true;
  };

  const selectRow = (r: FieldRow, extend: boolean) => {
    if (r.kind !== "field" || (extend && range(r))) return;
    anchor.current = r.key;
    props.onSelect(r.page, [r.field.id]);
  };

  /** What a command on this row acts on: the selection, if the row is in it. */
  const acted = (r: FieldRow & { kind: "field" }) => (isChosen(r) ? selected!.ids : [r.field.id]);

  const reorder = (page: number, ids: number[] | null) => {
    if (!ids || busy) return;
    props.onReorder(page, ids);
    setReveal((n) => n + 1);
  };

  const endRename = (input: HTMLInputElement, apply: boolean, focusList: (() => void) | null) => {
    // Moving the focus blurs the box, which must not apply a second time.
    if (!renaming || input.dataset.done) return;
    input.dataset.done = "true";
    setRenaming(null);
    focusList?.();
    const name = input.value.trim();
    if (apply && !busy && name && name !== renaming.name) props.onRename(renaming.page, renaming.id, name);
  };

  const focusInput = useCallback((input: HTMLInputElement | null) => {
    input?.focus();
    input?.select();
  }, []);

  const renderField = (r: FieldRow, focusList: () => void) => {
    if (r.kind === "page") {
      const order = props.tabOrder(r.page);
      return (
        <>
          <span className="panel-title fields-page">Page {r.page + 1}</span>
          <span className="fields-count">{r.count}</span>
          <select
            className="fields-order"
            aria-label={`Tab order for page ${r.page + 1}`}
            title="Tab order"
            value={order ?? ""}
            disabled={busy}
            onFocus={() => setActive(r.key)}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.ctrlKey || e.metaKey || e.key === "Tab") return;
              e.stopPropagation();
              if (e.key === "Escape") focusList();
            }}
            onChange={(e) => props.onTabOrder(r.page, e.target.value as TabOrder)}
          >
            {!order && (
              <option value="" disabled>
                Order in the file
              </option>
            )}
            <option value="rows">By rows</option>
            <option value="columns">By columns</option>
            <option value="manual">Manual</option>
          </select>
        </>
      );
    }
    const { field } = r;
    const Icon = FIELD_ICONS[field.type];
    return (
      <>
        <span className={`fields-icon kind-${field.type}`} role="img" aria-label={FIELD_NAMES[field.type]}>
          <Icon size={14} />
        </span>
        {renaming?.key === r.key ? (
          <input
            ref={focusInput}
            className="panel-rename"
            aria-label="Field name"
            defaultValue={renaming.name}
            autoComplete="off"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (!e.ctrlKey && !e.metaKey) e.stopPropagation();
              if (e.nativeEvent.isComposing || (e.key !== "Enter" && e.key !== "Escape")) return;
              e.preventDefault();
              endRename(e.currentTarget, e.key === "Enter", focusList);
            }}
            onBlur={(e) => endRename(e.currentTarget, true, null)}
          />
        ) : (
          <span className="panel-title">{field.name}</span>
        )}
        {field.calculated && (
          <span className="fields-calculated" role="img" aria-label="calculated" title="Calculated">
            =
          </span>
        )}
      </>
    );
  };

  const fieldKeys = (e: KeyboardEvent, r: FieldRow, focusList: () => void) => {
    const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
    if (r.kind === "page") {
      if (!plain || (e.key !== "Enter" && e.key !== " ")) return false;
      // The row the keyboard is on is always in the page.
      const tree = e.currentTarget as HTMLElement;
      tree.querySelector<HTMLSelectElement>(`[aria-label="Tab order for page ${r.page + 1}"]`)?.focus();
      return true;
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      if (!filtering) {
        const ids = pageIds(r.page);
        const from = ids.indexOf(r.field.id);
        reorder(r.page, moveItem(ids, from, from + (e.key === "ArrowUp" ? -1 : 1)));
      }
      return true;
    }
    if (!plain) return false;
    if (e.key === "Enter") {
      if (!busy && !e.repeat) props.onEdit(r.page, r.field.id);
    } else if (e.key === "F2") {
      if (!busy) setRenaming({ key: r.key, page: r.page, id: r.field.id, name: r.field.name });
    } else if (isDeleteKey(e)) {
      if (!busy && !e.repeat) props.onDelete(r.page, acted(r));
      focusList();
    } else return false;
    return true;
  };

  // ---- Calculation order ---------------------------------------------------

  const calcItems = useMemo<CalcRow[]>(() => {
    const names = calculationOrder ?? panelRows(fields, "", pageCount).flatMap((r) => (r.kind === "field" && r.field.calculated ? [r.field.name] : []));
    return [...new Set(names)].map((name) => ({ key: name, name }));
  }, [calculationOrder, fields, pageCount]);
  const canCalc = !!onCalculationOrder && !busy;

  const calcMove = (from: number, to: number) => {
    const next = moveItem(
      calcItems.map((i) => i.name),
      from,
      to,
    );
    if (!next || !canCalc) return;
    onCalculationOrder!(next);
    setReveal((n) => n + 1);
  };

  if (!fields.length) {
    return (
      <div className="fields-panel">
        <p className="panel-note">This document has no form fields.</p>
        <p className="panel-note">Select a field tool and drag on a page. As an alternative, use Find fields automatically.</p>
      </div>
    );
  }

  const tab = (which: "fields" | "calculation", label: string) => (
    <button type="button" aria-pressed={view === which} onClick={() => setView(which)}>
      {label}
    </button>
  );

  return (
    <div className="fields-panel">
      <div className="fields-views" role="group" aria-label="View">
        {tab("fields", "Fields")}
        {tab("calculation", "Calculation order")}
      </div>
      {view === "fields" ? (
        <>
          <div className="fields-filter">
            <input
              type="search"
              aria-label="Filter fields by name"
              placeholder="Filter by name"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.ctrlKey || e.metaKey || e.key === "Tab") return;
                e.stopPropagation();
                if (e.key === "Escape") setFilter("");
              }}
            />
            <span className="fields-count" role="status">
              {filtering ? `${shown} of ${fields.length}` : `${shown} ${shown === 1 ? "field" : "fields"}`}
            </span>
          </div>
          {items.length ? (
            <VirtualList<FieldRow>
              items={items}
              label="Form fields"
              active={active}
              onActive={(r) => setActive(r.key)}
              reveal={reveal}
              multiple
              isSelected={(r) => !!isChosen(r)}
              level={(r) => (r.kind === "page" ? 1 : 2)}
              render={renderField}
              className={(r) => (r.kind === "page" ? "fields-heading" : isChosen(r) ? "fields-row panel-current" : "fields-row")}
              keep={renaming?.key}
              onClick={(r, e) => {
                if (r.kind !== "field") return;
                if ((e.ctrlKey || e.metaKey) && selected?.page === r.page) {
                  anchor.current = r.key;
                  props.onSelect(r.page, toggled(selected.ids, r.field.id));
                } else selectRow(r, e.shiftKey);
              }}
              onStep={selectRow}
              onKey={fieldKeys}
              canDrag={(r) => r.kind === "field" && !busy && !filtering && renaming?.key !== r.key}
              canDrop={(from, over) => over.kind === "field" && over.page === from.page && over.key !== from.key}
              onDrop={(from, over, after) => {
                if (from.kind !== "field" || over.kind !== "field") return;
                const ids = pageIds(from.page);
                const at = ids.indexOf(from.field.id);
                reorder(from.page, moveItem(ids, at, dropIndex(at, ids.indexOf(over.field.id), after)));
              }}
            />
          ) : (
            <p className="panel-note">No field name contains this text.</p>
          )}
        </>
      ) : calcItems.length ? (
        <VirtualList<CalcRow>
          items={calcItems}
          label="Calculation order"
          active={calcActive}
          onActive={(r) => setCalcActive(r.key)}
          reveal={reveal}
          multiple={false}
          isSelected={(r) => r.key === (calcActive ?? calcItems[0].key)}
          render={(r) => (
            <>
              <span className="fields-number" aria-hidden="true">
                {calcItems.indexOf(r) + 1}
              </span>
              <span className="panel-title">{r.name}</span>
            </>
          )}
          className={() => "fields-row"}
          onClick={() => {}}
          onStep={() => {}}
          onKey={(e, r) => {
            if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return false;
            const from = calcItems.indexOf(r);
            setCalcActive(r.key);
            calcMove(from, from + (e.key === "ArrowUp" ? -1 : 1));
            return true;
          }}
          canDrag={() => canCalc}
          canDrop={(from, over) => from.key !== over.key}
          onDrop={(from, over, after) => {
            const at = calcItems.indexOf(from);
            calcMove(at, dropIndex(at, calcItems.indexOf(over), after));
          }}
        />
      ) : (
        <p className="panel-note">The document has no calculated fields.</p>
      )}
    </div>
  );
}
