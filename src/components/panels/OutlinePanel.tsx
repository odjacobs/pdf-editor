import { useId, useMemo, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { EngineClient } from "../../engine/client";
import type { OutlineNode, Point } from "../../engine/types";
import { useVisibleRange } from "../virtual";
import { useLoaded } from "./useLoaded";
import "./panels.css";

/** Height of every row, matching .panel-row: the list's layout is computed, not measured. */
const ROW = 28;
/** Deeper bookmarks are indented no further, so their titles keep some room. */
const MAX_INDENT = 10;

/** One bookmark, in the flat list of them all in document order. */
interface Entry {
  node: OutlineNode;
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
  const add = (nodes: OutlineNode[], depth: number, parent: number) =>
    nodes.forEach((node, i) => {
      const index = entries.length;
      const entry = { node, depth, parent, end: 0, place: i + 1, siblings: nodes.length };
      entries.push(entry);
      add(node.children, depth + 1, index);
      entry.end = entries.length;
    });
  add(tree, 0, -1);
  return entries;
}

/** The same bookmarks, whatever pages they now lead to. */
const sameTree = (a: Entry[], b: Entry[]) =>
  a.length === b.length && a.every((e, i) => e.depth === b[i].depth && e.node.title === b[i].node.title);

const leadsSomewhere = (node: OutlineNode) => node.page !== null || node.uri !== null;

interface Props {
  engine: EngineClient;
  /** Changes whenever the document does: the bookmarks are then read again. */
  revision: number;
  /** The page shown in the viewer, counted from 0. */
  current: number;
  onGoTo: (page: number, at: Point | null) => void;
  /** A bookmark leading outside the document. The address is as the file gives it: check it before opening. */
  onOpenUri: (uri: string) => void;
}

/** The document's bookmarks, as a tree that can be worked by mouse or keyboard. */
export function OutlinePanel({ engine, revision, current, onGoTo, onOpenUri }: Props) {
  const { data, error } = useLoaded(engine, (e) => e.call("outline"), revision);
  const entries = useMemo(() => flatten(data ?? []), [data]);
  const id = useId();

  /** Which entries are expanded, and which one the keyboard is on, for the list they belong to. */
  const [view, setView] = useState<{ entries: Entry[]; expanded: ReadonlySet<number>; active: number }>({
    entries: [],
    expanded: new Set(),
    active: 0,
  });
  // A new list starts as the file asks. An unchanged tree keeps what the user opened and closed.
  if (view.entries !== entries && data) {
    setView(
      sameTree(view.entries, entries)
        ? { ...view, entries }
        : { entries, expanded: new Set(entries.flatMap((e, i) => (e.node.open && e.end > i + 1 ? [i] : []))), active: 0 },
    );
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

  const setActive = (index: number) => setView((v) => ({ ...v, active: index }));

  const toggle = (index: number) =>
    setView((v) => {
      const next = new Set(v.expanded);
      if (!next.delete(index)) next.add(index);
      // Closing over the row the keyboard is on moves it to the closed one.
      const hidden = !next.has(index) && v.active > index && v.active < v.entries[index].end;
      return { ...v, expanded: next, active: hidden ? index : v.active };
    });

  const activate = ({ node }: Entry) => {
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

  const onKeyDown = (e: React.KeyboardEvent) => {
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
        The bookmarks could not be read: {error}
      </p>
    );
  }
  if (!data) return <p className="panel-note" role="status">Loading bookmarks…</p>;
  if (!entries.length) return <p className="panel-note">This document has no bookmarks.</p>;

  return (
    <div
      className="panel-scroll panel-tree"
      ref={setPanel}
      role="tree"
      aria-label="Bookmarks"
      tabIndex={0}
      aria-activedescendant={`${id}-${rows[activeRow]}`}
      onKeyDown={onKeyDown}
    >
      <div className="panel-rows" role="none" style={{ height: rows.length * ROW }}>
        {drawn.map((row) => {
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
              ]
                .filter(Boolean)
                .join(" ")}
              style={{ top: row * ROW, paddingLeft: 4 + Math.min(entry.depth, MAX_INDENT) * 14 }}
              title={node.uri !== null && node.page === null ? `${title}\n${node.uri}` : title}
              onClick={() => {
                setActive(index);
                activate(entry);
              }}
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
              <span className="panel-title">{title}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
