import { useEffect, useMemo, useRef, useState } from "react";
import type { EngineClient } from "../engine/client";
import type { PageInfo } from "../engine/types";
import { PageCanvas } from "./PageCanvas";
import { readFile, type OpenedFile } from "../platform/files";
import { gapAt, useVisibleRange } from "./virtual";

/** Sent to the panel by the app when the desktop shell reports a file dropped on it. */
export const FILE_DROPPED = "file-dropped";
export type FileDropped = CustomEvent<{ file: OpenedFile; clientY: number }>;

/** Space around a thumbnail's picture: its padding and border, the page number under it, and the gap to the next. */
const EXTRA = 34;
const GAP = 6;
const MARGIN = 10;

const sorted = (pages: Iterable<number>) => [...pages].sort((a, b) => a - b);
const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);

interface Props {
  engine: EngineClient;
  pages: PageInfo[];
  /** Bumped whenever the document changes, to redraw the pictures. */
  revision: number;
  /** Width of a thumbnail's picture, in CSS pixels. */
  width: number;
  /** The page shown in the viewer. */
  current: number;
  /** Pages explicitly selected (Ctrl/Shift+click). */
  selection: ReadonlySet<number>;
  onSelect: (pages: ReadonlySet<number>) => void;
  onGoTo: (index: number) => void;
  /** Pages were dragged to the gap before page `slot`. */
  onMove: (pages: number[], slot: number) => unknown;
  /** A file was dropped on the gap before page `slot`. */
  onDropFile: (file: OpenedFile, slot: number) => unknown;
}

/** The panel of page thumbnails: pick, select and reorder pages, or drop a file between them. */
export function Thumbnails({ engine, pages, revision, width, current, selection, onSelect, onGoTo, onMove, onDropFile }: Props) {
  const [panel, setPanel] = useState<HTMLElement | null>(null);
  /** Gap in the list that a drag would drop into. */
  const [dropSlot, setDropSlot] = useState<number | null>(null);
  /** Pages being dragged within the panel. */
  const dragging = useRef<number[] | null>(null);
  /** Anchor page for Shift+click range selection. */
  const rangeAnchor = useRef(0);

  /** Where each thumbnail sits in the panel. */
  const layout = useMemo(() => {
    let top = MARGIN;
    return pages.map((page) => {
      const height = Math.round((page.height * width) / page.width) + EXTRA;
      const entry = { top, height };
      top += height + GAP;
      return entry;
    });
  }, [pages, width]);
  const last = layout[layout.length - 1];
  const [first, lastShown] = useVisibleRange(panel, layout);

  // Keep the current page's thumbnail in view.
  useEffect(() => {
    const slot = layout[current];
    if (!panel || !slot) return;
    if (slot.top < panel.scrollTop) panel.scrollTop = slot.top - MARGIN;
    else if (slot.top + slot.height > panel.scrollTop + panel.clientHeight) {
      panel.scrollTop = slot.top + slot.height + MARGIN - panel.clientHeight;
    }
  }, [panel, current]); // eslint-disable-line react-hooks/exhaustive-deps

  const onClick = (index: number, e: React.MouseEvent) => {
    if (e.shiftKey) {
      const from = Math.min(rangeAnchor.current, index);
      onSelect(new Set(range(from, Math.abs(rangeAnchor.current - index) + 1)));
    } else if (e.ctrlKey || e.metaKey) {
      // Start from the page being viewed so Ctrl+click adds to it.
      const next = new Set(selection.size ? selection : [current]);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      onSelect(next);
      rangeAnchor.current = index;
    } else {
      onSelect(new Set());
      rangeAnchor.current = index;
      onGoTo(index);
    }
  };

  /** The gap between thumbnails nearest to a pointer position. */
  const slotAt = (clientY: number) =>
    panel ? gapAt(layout, clientY - panel.getBoundingClientRect().top + panel.scrollTop) : 0;

  // A file dropped on the desktop app's window arrives from the shell, by way of the app.
  const latest = useRef({ slotAt, onDropFile });
  latest.current = { slotAt, onDropFile };
  useEffect(() => {
    if (!panel) return;
    const drop = (event: Event) => {
      const { file, clientY } = (event as FileDropped).detail;
      latest.current.onDropFile(file, latest.current.slotAt(clientY));
    };
    panel.addEventListener(FILE_DROPPED, drop);
    return () => panel.removeEventListener(FILE_DROPPED, drop);
  }, [panel]);

  const onDragOver = (e: React.DragEvent) => {
    const fromFile = e.dataTransfer.types.includes("Files");
    if (!dragging.current && !fromFile) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = dragging.current ? "move" : "copy";
    setDropSlot(slotAt(e.clientY));
  };

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const slot = slotAt(e.clientY);
    const moved = dragging.current;
    dragging.current = null;
    setDropSlot(null);
    if (moved) onMove(moved, slot);
    else if (e.dataTransfer.files[0]) onDropFile(readFile(e.dataTransfer.files[0]), slot);
  };

  return (
    <aside
      className="thumbs"
      ref={setPanel}
      onDragOver={onDragOver}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropSlot(null);
      }}
      onDrop={onDrop}
    >
      <div className="thumb-list" style={{ height: last ? last.top + last.height + MARGIN : 0 }}>
        {range(first, lastShown - first + 1).map((i) => {
          const page = pages[i];
          if (!page) return null;
          return (
            <button
              key={i}
              style={{ top: layout[i].top }}
              className={[
                "thumb",
                i === current && "current",
                selection.has(i) && "selected",
                dropSlot === i && "drop-before",
                dropSlot === pages.length && i === pages.length - 1 && "drop-after",
              ]
                .filter(Boolean)
                .join(" ")}
              aria-pressed={selection.has(i)}
              draggable
              onClick={(e) => onClick(i, e)}
              onDragStart={(e) => {
                dragging.current = selection.has(i) ? sorted(selection) : [i];
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", `Page ${i + 1}`);
              }}
              onDragEnd={() => {
                dragging.current = null;
                setDropSlot(null);
              }}
            >
              <PageCanvas engine={engine} index={i} page={page} cssScale={width / page.width} revision={revision} root={panel} />
              <span>{i + 1}</span>
            </button>
          );
        })}
      </div>
    </aside>
  );
}
