import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import {
  ArrowDown,
  ArrowUp,
  BookmarkPlus,
  ChevronDown,
  ChevronRight,
  Crosshair,
  IndentDecrease,
  IndentIncrease,
  Pencil,
  Trash2,
} from "lucide-react";
import type { EngineClient } from "../../engine/client";
import type { BookmarkPath } from "../../engine/edit-types";
import type { OutlineNode, Point } from "../../engine/types";
import {
  addPlace,
  dropPlace,
  indent,
  moveDown,
  moveUp,
  nearestPath,
  nodeAt,
  outdent,
  pathAfterDelete,
  pathAfterInsert,
  pathAfterMove,
  samePath,
  type DropWhere,
  type Place,
} from "../edit/bookmarks";
import { useVisibleRange } from "../virtual";
import { useLoaded } from "./useLoaded";
import "./panels.css";
import { shortcut } from "../../platform/keys";

/** Height of every row, matching .panel-row: the list's layout is computed, not measured. */
const ROW = 28;
/** Deeper bookmarks are indented no further, so their titles keep some room. */
const MAX_INDENT = 10;
/** The name a new bookmark has until it is given one. */
const NEW_TITLE = "New bookmark";
/** How far the pointer goes, in pixels, before a press on a row becomes a drag. */
const DRAG_START = 5;

/** One bookmark, in the flat list of them all in document order. */
interface Entry {
  node: OutlineNode;
  path: BookmarkPath;
  depth: number;
  /** Index of the entry it sits under, or -1. */
  parent: number;
  /** Index just past the last entry under it. */
  end: number;
  /** Place among its siblings, counted from 1, and how many there are. */
  place: number;
  siblings: number;
}

function flatten(tree: OutlineNode[]): Entry[] {
  const entries: Entry[] = [];
  const add = (nodes: OutlineNode[], above: BookmarkPath, parent: number) =>
    nodes.forEach((node, i) => {
      const index = entries.length;
      const path = [...above, i];
      const entry = { node, path, depth: above.length, parent, end: 0, place: i + 1, siblings: nodes.length };
      entries.push(entry);
      add(node.children, path, index);
      entry.end = entries.length;
    });
  add(tree, [], -1);
  return entries;
}

/** The same bookmarks, whatever pages they now lead to. */
const sameTree = (a: Entry[], b: Entry[]) =>
  a.length === b.length && a.every((e, i) => e.depth === b[i].depth && e.node.title === b[i].node.title);

const leadsSomewhere = (node: OutlineNode) => node.page !== null || node.uri !== null;

/** The changes the panel can ask for. The tree is read again when `revision` changes. */
export interface OutlineEdit {
  /** Add a bookmark leading to the current view. */
  onAdd: (parent: BookmarkPath, index: number, title: string) => void;
  onRename: (path: BookmarkPath, title: string) => void;
  /** Point a bookmark at the current view. */
  onRetarget: (path: BookmarkPath) => void;
  /** `toParent` is a path as the tree is before the move; `index` is the place among its children after it. */
  onMove: (path: BookmarkPath, toParent: BookmarkPath, index: number) => void;
  onDelete: (path: BookmarkPath) => void;
  busy: boolean;
}

/** What an edit that was asked for should leave behind, used when the tree comes back. */
interface Intent {
  /** Where the keyboard goes. */
  active: BookmarkPath;
  /** The title expected there, or null for any. */
  title: string | null;
  /** How many bookmarks there will be. */
  count: number;
  rename?: boolean;
  /** Where a bookmark that was there before is now; null when it is gone. */
  remap: (path: BookmarkPath) => BookmarkPath | null;
}

interface View {
  /** The engine the entries came from; null before any have. */
  engine: EngineClient | null;
  entries: Entry[];
  expanded: ReadonlySet<number>;
  active: number;
  /** Raised when the active row should be scrolled to. */
  reveal: number;
}

/** The view of a tree that has been read again after a change, keeping what was open and where the keyboard was. */
function carryOver(view: View, entries: Entry[], intent: Intent | null): View {
  const remap = intent?.remap ?? ((path: BookmarkPath) => path);
  const was = new Map<string, boolean>();
  view.entries.forEach((e, i) => {
    const path = e.end > i + 1 ? remap(e.path) : null;
    if (path) was.set(path.join(), view.expanded.has(i));
  });
  const expanded = new Set(
    entries.flatMap((e, i) => (e.end > i + 1 && (was.get(e.path.join()) ?? e.node.open) ? [i] : [])),
  );
  const wanted = intent?.active ?? view.entries[view.active]?.path ?? [0];
  const found = nearestPath(
    entries.filter((e) => e.depth === 0).map((e) => e.node),
    wanted,
  );
  const active = Math.max(0, found ? entries.findIndex((e) => samePath(e.path, found)) : 0);
  for (let i = entries[active]?.parent ?? -1; i >= 0; i = entries[i].parent) expanded.add(i);
  return { ...view, entries, expanded, active, reveal: view.reveal + 1 };
}

interface Props {
  engine: EngineClient;
  /** Changes whenever the document does: the bookmarks are then read again. */
  revision: number;
  /** The page shown in the viewer, counted from 0. */
  current: number;
  onGoTo: (page: number, at: Point | null) => void;
  /** A bookmark leading outside the document. The address is as the file gives it: check it before opening. */
  onOpenUri: (uri: string) => void;
  /** A bookmark was chosen, wherever it leads: for one that runs a script. */
  onActivate?: (path: BookmarkPath) => void;
  /** Given when the bookmarks may be changed. */
  edit?: OutlineEdit;
}

/** The document's bookmarks, as a tree that can be worked by mouse or keyboard. */
export function OutlinePanel({ engine, revision, current, onGoTo, onOpenUri, onActivate, edit }: Props) {
  const { data, error } = useLoaded(engine, (e) => e.call("outline"), revision);
  const entries = useMemo(() => flatten(data ?? []), [data]);
  const id = useId();

  /** Which entries are expanded, and which one the keyboard is on, for the list they belong to. */
  const [view, setView] = useState<View>({ engine: null, entries: [], expanded: new Set(), active: 0, reveal: 0 });
  const [pending, setPending] = useState<Intent | null>(null);
  const [renaming, setRenaming] = useState<{ index: number; path: BookmarkPath; title: string } | null>(null);
  /** The bookmark with others under it that is about to be deleted. */
  const [confirming, setConfirming] = useState<number | null>(null);
  const [drag, setDrag] = useState<{ from: number; over: number; where: DropWhere; place: Place | null } | null>(null);
  const press = useRef<{ index: number; x: number; y: number; pointer: number } | null>(null);
  // A new document starts as the file asks. An unchanged tree keeps what the user opened and
  // closed, and a changed one of the same document keeps what it can.
  if (view.entries !== entries && data) {
    const kept = view.engine === engine;
    if (kept && sameTree(view.entries, entries)) {
      setView({ ...view, entries });
    } else {
      const intent =
        kept &&
        pending &&
        pending.count === entries.length &&
        (pending.title === null || nodeAt(data, pending.active)?.title === pending.title)
          ? pending
          : null;
      const next: View = kept
        ? carryOver(view, entries, intent)
        : {
            engine,
            entries,
            expanded: new Set(entries.flatMap((e, i) => (e.node.open && e.end > i + 1 ? [i] : []))),
            active: 0,
            reveal: view.reveal,
          };
      setView(next);
      const added = intent?.rename ? entries[next.active] : undefined;
      setRenaming(added ? { index: next.active, path: added.path, title: added.node.title } : null);
      setConfirming(null);
      setDrag(null);
      setPending(null);
    }
  }
  const { expanded, active } = view;

  /** Indices of the entries on show: those with every ancestor expanded. */
  const rows = useMemo(() => {
    const shown: number[] = [];
    for (let i = 0; i < entries.length; i = expanded.has(i) ? i + 1 : entries[i].end) shown.push(i);
    return shown;
  }, [entries, expanded]);
  const layout = useMemo(() => rows.map((_, i) => ({ top: i * ROW, height: ROW })), [rows]);

  const marked = useMemo(() => {
    for (let i = entries.length - 1; i >= 0; i--) {
      const { page } = entries[i].node;
      if (page !== null && page <= current) return i;
    }
    return -1;
  }, [entries, current]);

  const [panel, setPanel] = useState<HTMLElement | null>(null);
  const [first, last] = useVisibleRange(panel, layout);
  const activeRow = Math.max(0, rows.indexOf(active));

  // The row the keyboard is on exists even when scrolled far away, as the tree refers to it.
  const drawn: number[] = [];
  for (let row = first; row <= last; row++) drawn.push(row);
  if (rows.length && (activeRow < first || activeRow > last)) drawn.push(activeRow);

  // After an edit the row the keyboard is on may have moved out of sight.
  useEffect(() => {
    if (!panel) return;
    const top = activeRow * ROW;
    if (top < panel.scrollTop) panel.scrollTop = top;
    else if (top + ROW > panel.scrollTop + panel.clientHeight) panel.scrollTop = top + ROW - panel.clientHeight;
  }, [panel, view.reveal]); // eslint-disable-line react-hooks/exhaustive-deps

  const setActive = (index: number) => {
    setConfirming(null);
    setView((v) => ({ ...v, active: index }));
  };

  const toggle = (index: number) => {
    setConfirming(null);
    setView((v) => {
      const next = new Set(v.expanded);
      if (!next.delete(index)) next.add(index);
      // Closing over the row the keyboard is on moves it to the closed one.
      const hidden = !next.has(index) && v.active > index && v.active < v.entries[index].end;
      return { ...v, expanded: next, active: hidden ? index : v.active };
    });
  };

  const activate = ({ node, path }: Entry) => {
    onActivate?.(path);
    if (node.page !== null) onGoTo(node.page, node.at);
    else if (node.uri !== null) onOpenUri(node.uri);
  };

  /** Put the keyboard on a row and bring it into view. */
  const moveTo = (row: number) => {
    const to = Math.min(rows.length - 1, Math.max(0, row));
    setActive(rows[to]);
    if (!panel) return;
    const top = to * ROW;
    if (top < panel.scrollTop) panel.scrollTop = top;
    else if (top + ROW > panel.scrollTop + panel.clientHeight) panel.scrollTop = top + ROW - panel.clientHeight;
  };

  // ---- Editing -------------------------------------------------------------

  const chosen = entries[rows[activeRow]] as Entry | undefined;
  const places = chosen && {
    up: moveUp(chosen.path),
    down: moveDown(data ?? [], chosen.path),
    in: indent(data ?? [], chosen.path),
    out: outdent(chosen.path),
  };
  const locked = !edit || edit.busy;

  const add = () => {
    if (locked) return;
    const { toParent, index } = addPlace(chosen?.path ?? null);
    const path = [...toParent, index];
    setPending({ active: path, title: NEW_TITLE, count: entries.length + 1, rename: true, remap: (p) => pathAfterInsert(p, path) });
    panel?.focus();
    edit.onAdd(toParent, index, NEW_TITLE);
  };

  const move = (entry: Entry, place: Place | null) => {
    if (locked || !place) return;
    const from = entry.path;
    setPending({
      active: pathAfterMove(from, from, place),
      title: entry.node.title,
      count: entries.length,
      remap: (p) => pathAfterMove(p, from, place),
    });
    panel?.focus();
    edit.onMove(from, place.toParent, place.index);
  };

  const remove = (index: number) => {
    const entry = entries[index];
    if (locked || !entry) return;
    setConfirming(null);
    setPending({
      active: entry.path,
      title: null,
      count: entries.length - (entry.end - index),
      remap: (p) => pathAfterDelete(p, entry.path),
    });
    panel?.focus();
    edit.onDelete(entry.path);
  };

  /** Delete the active bookmark, asking first when others go with it. */
  const askRemove = () => {
    const index = rows[activeRow];
    if (locked || !entries[index]) return;
    if (entries[index].end > index + 1) setConfirming(index);
    else remove(index);
  };

  const startRename = () => {
    if (locked || !chosen) return;
    setConfirming(null);
    setRenaming({ index: rows[activeRow], path: chosen.path, title: chosen.node.title });
  };

  const retarget = () => {
    if (locked || !chosen) return;
    panel?.focus();
    edit.onRetarget(chosen.path);
  };

  /** Leave rename mode, applying what is in the box unless told not to. */
  const endRename = (input: HTMLInputElement, apply: boolean, refocus: boolean) => {
    // Moving the focus blurs the box, which must not apply a second time.
    if (!renaming || input.dataset.done) return;
    input.dataset.done = "true";
    setRenaming(null);
    if (refocus) panel?.focus();
    const title = input.value.trim();
    if (!apply || !title || title === renaming.title) return;
    setPending({ active: renaming.path, title, count: entries.length, remap: (p) => p });
    edit?.onRename(renaming.path, title);
  };

  const focusInput = useCallback((input: HTMLInputElement | null) => {
    input?.focus();
    input?.select();
  }, []);
  const focusButton = useCallback((button: HTMLButtonElement | null) => button?.focus(), []);

  // ---- Dragging ------------------------------------------------------------

  const stopDrag = () => {
    press.current = null;
    setDrag(null);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const start = press.current;
    if (!start || !panel || e.pointerId !== start.pointer) return;
    if (!(e.buttons & 1) || locked) return stopDrag();
    if (!drag) {
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < DRAG_START) return;
      panel.setPointerCapture(e.pointerId);
      panel.focus();
      setActive(start.index);
    }
    const box = panel.getBoundingClientRect();
    // Near an edge, the list scrolls as the pointer moves.
    if (e.clientY < box.top + ROW) panel.scrollTop -= ROW / 2;
    else if (e.clientY > box.bottom - ROW) panel.scrollTop += ROW / 2;
    const y = e.clientY - box.top + panel.scrollTop;
    const outside = e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom;
    const over = outside ? -1 : (rows[Math.floor(y / ROW)] ?? -1);
    const share = (y % ROW) / ROW;
    // Below an open bookmark is the start of what is under it.
    const open = over >= 0 && expanded.has(over) && entries[over].end > over + 1;
    const where: DropWhere = share < 0.25 ? "before" : share > 0.75 ? (open ? "first" : "after") : "into";
    const place = over < 0 ? null : dropPlace(data ?? [], entries[start.index].path, entries[over].path, where);
    setDrag({ from: start.index, over, where, place });
  };

  const onPointerUp = () => {
    if (drag?.place) move(entries[drag.from], drag.place);
    stopDrag();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape" && (drag || confirming !== null)) {
      e.preventDefault();
      e.stopPropagation();
      stopDrag();
      setConfirming(null);
      return;
    }
    if (edit && places && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      const to = { ArrowUp: places.up, ArrowDown: places.down, ArrowLeft: places.out, ArrowRight: places.in };
      if (e.key in to) {
        // Also keeps Alt+Left and Alt+Right from going back and forward in the web view.
        e.preventDefault();
        e.stopPropagation();
        move(chosen!, to[e.key as keyof typeof to]);
        return;
      }
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const index = rows[activeRow];
    const entry = entries[index];
    if (!entry) return;
    const parent = entry.end > index + 1;
    const keys: Record<string, () => void> = {
      ArrowUp: () => moveTo(activeRow - 1),
      ArrowDown: () => moveTo(activeRow + 1),
      Home: () => moveTo(0),
      End: () => moveTo(rows.length - 1),
      ArrowRight: () => {
        if (!parent) return;
        if (expanded.has(index)) moveTo(activeRow + 1);
        else toggle(index);
      },
      ArrowLeft: () => {
        if (parent && expanded.has(index)) toggle(index);
        else if (entry.parent >= 0) moveTo(rows.indexOf(entry.parent));
      },
      Enter: () => activate(entry),
      " ": () => activate(entry),
      ...(edit && { F2: startRename, Delete: askRemove }),
    };
    const handle = keys[e.key];
    if (!handle) return;
    e.preventDefault();
    // The app uses the arrows, Home and End to move through the pages.
    e.stopPropagation();
    handle();
  };

  if (error) {
    return (
      <p className="panel-note panel-error" role="alert">
        The program cannot read the bookmarks: {error}
      </p>
    );
  }
  if (!data) return <p className="panel-note" role="status">The program reads the bookmarks…</p>;
  if (!entries.length) {
    const note = <p className="panel-note">This document has no bookmarks.</p>;
    if (!edit) return note;
    return (
      <div className="panel-outline">
        {note}
        <div className="panel-outline-empty">
          <Button size="sm" label="Add bookmark" icon={<BookmarkPlus size={16} />} isDisabled={edit.busy} onClick={add} />
        </div>
      </div>
    );
  }

  const tool = (label: string, icon: React.ReactNode, enabled: boolean, run: () => void, keys?: string) => (
    <Button
      variant="ghost"
      size="sm"
      label={label}
      tooltip={keys ? `${label} (${shortcut(keys)})` : label}
      icon={icon}
      isIconOnly
      isDisabled={locked || !enabled}
      onClick={run}
    />
  );

  const tree = (
    <div
      className={["panel-scroll panel-tree", edit && "panel-editable", drag && "panel-dragging"].filter(Boolean).join(" ")}
      ref={setPanel}
      role="tree"
      aria-label="Bookmarks"
      tabIndex={0}
      aria-activedescendant={`${id}-${rows[activeRow]}`}
      onKeyDown={onKeyDown}
      onPointerMove={edit && onPointerMove}
      onPointerUp={edit && onPointerUp}
      onPointerCancel={edit && stopDrag}
    >
      <div className="panel-rows" role="none" style={{ height: rows.length * ROW }}>
        {/* In document order, so that a row holding the focus is never moved in the page. */}
        {drawn.sort((a, b) => a - b).map((row) => {
          const index = rows[row];
          const entry = entries[index];
          if (!entry) return null;
          const { node } = entry;
          const parent = entry.end > index + 1;
          const title = node.title || "Untitled";
          return (
            <div
              key={index}
              id={`${id}-${index}`}
              role="treeitem"
              aria-level={entry.depth + 1}
              aria-posinset={entry.place}
              aria-setsize={entry.siblings}
              aria-expanded={parent ? expanded.has(index) : undefined}
              aria-selected={index === rows[activeRow]}
              aria-disabled={!leadsSomewhere(node) && !parent ? true : undefined}
              aria-current={index === marked ? "page" : undefined}
              className={[
                "panel-row",
                index === marked && "panel-current",
                index === rows[activeRow] && "panel-active",
                !leadsSomewhere(node) && "panel-dim",
                drag?.from === index && "panel-dragged",
                drag?.over === index && drag.place && `panel-drop-${drag.where}`,
              ]
                .filter(Boolean)
                .join(" ")}
              style={{ top: row * ROW, paddingLeft: 4 + Math.min(entry.depth, MAX_INDENT) * 14 }}
              title={node.uri !== null && node.page === null ? `${title}\n${node.uri}` : title}
              onClick={() => {
                setActive(index);
                activate(entry);
              }}
              onPointerDown={
                edit &&
                ((e) => {
                  // Not by touch, where a drag scrolls the list.
                  if (locked || e.button !== 0 || e.pointerType === "touch" || renaming?.index === index) return;
                  if ((e.target as Element).closest(".panel-twisty")) return;
                  press.current = { index, x: e.clientX, y: e.clientY, pointer: e.pointerId };
                })
              }
            >
              {/* For the mouse only: the keyboard opens and closes with the left and right arrows. */}
              <span
                className="panel-twisty"
                aria-hidden="true"
                onClick={(e) => {
                  if (!parent) return;
                  e.stopPropagation();
                  toggle(index);
                }}
              >
                {parent && (expanded.has(index) ? <ChevronDown size={14} /> : <ChevronRight size={14} />)}
              </span>
              {renaming?.index === index ? (
                <input
                  ref={focusInput}
                  className="panel-rename"
                  aria-label="Bookmark title"
                  defaultValue={renaming.title}
                  autoComplete="off"
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => {
                    // The tree and the app have their own uses for these keys.
                    if (!e.ctrlKey && !e.metaKey) e.stopPropagation();
                    if (e.nativeEvent.isComposing || (e.key !== "Enter" && e.key !== "Escape")) return;
                    e.preventDefault();
                    endRename(e.currentTarget, e.key === "Enter", true);
                  }}
                  onBlur={(e) => endRename(e.currentTarget, true, false)}
                />
              ) : (
                <span className="panel-title">{title}</span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );

  if (!edit) return tree;

  const doomed = confirming === null ? undefined : entries[confirming];
  const under = doomed ? doomed.end - confirming! - 1 : 0;
  return (
    <div className="panel-outline">
      <div className="panel-tools" role="toolbar" aria-label="Edit bookmarks">
        {tool("Add bookmark", <BookmarkPlus size={16} />, true, add)}
        {tool("Rename", <Pencil size={16} />, !!chosen, startRename, "F2")}
        {tool("Set to current view", <Crosshair size={16} />, !!chosen, retarget)}
        {tool("Move up", <ArrowUp size={16} />, !!places?.up, () => move(chosen!, places!.up), "Alt+Up")}
        {tool("Move down", <ArrowDown size={16} />, !!places?.down, () => move(chosen!, places!.down), "Alt+Down")}
        {tool("Outdent", <IndentDecrease size={16} />, !!places?.out, () => move(chosen!, places!.out), "Alt+Left")}
        {tool("Indent", <IndentIncrease size={16} />, !!places?.in, () => move(chosen!, places!.in), "Alt+Right")}
        {tool("Delete", <Trash2 size={16} />, !!chosen, askRemove, "Delete")}
      </div>
      {doomed && (
        <div
          className="panel-confirm"
          role="alertdialog"
          aria-label="Delete bookmark"
          aria-describedby={`${id}-confirm`}
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            e.preventDefault();
            e.stopPropagation();
            setConfirming(null);
            panel?.focus();
          }}
        >
          <p id={`${id}-confirm`}>
            Delete “{doomed.node.title || "Untitled"}” and the {under === 1 ? "bookmark" : `${under} bookmarks`} under it?
          </p>
          <Button size="sm" variant="destructive" label="Delete" isDisabled={edit.busy} onClick={() => remove(confirming!)} />
          <Button
            ref={focusButton}
            size="sm"
            label="Cancel"
            onClick={() => {
              setConfirming(null);
              panel?.focus();
            }}
          />
        </div>
      )}
      {tree}
    </div>
  );
}
