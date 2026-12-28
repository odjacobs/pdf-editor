import { useEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { formatSize } from "../panels/format";
import { Frame } from "./fields";
import { shortcut } from "../../platform/keys";

export interface MergeFile {
  name: string;
  /** Null while not yet counted. */
  pages: number | null;
  /** In bytes. */
  size: number;
}

export interface MergeDialogProps {
  files: MergeFile[];
  /** Open the file picker and add what is chosen to `files`. */
  onAdd: () => void;
  onRemove: (index: number) => void;
  /** Take the file at `from` out and put it back so that it ends up at `to`. */
  onMove: (from: number, to: number) => void;
  onDone: (result: { bookmarks: boolean } | null) => void;
}

/** Put files in order to be combined into one. */
export function MergeDialog({ files, onAdd, onRemove, onMove, onDone }: MergeDialogProps) {
  const [bookmarks, setBookmarks] = useState(true);
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);
  const [said, setSaid] = useState("");
  const list = useRef<HTMLOListElement>(null);
  /** The row to give the focus to once the list has been put in its new order. */
  const refocus = useRef<number | null>(null);

  useEffect(() => {
    if (refocus.current === null) return;
    (list.current?.children[refocus.current] as HTMLElement | undefined)?.focus();
    refocus.current = null;
  }, [files]);

  const move = (from: number, to: number) => {
    if (to < 0 || to >= files.length || to === from) return;
    refocus.current = to;
    setSaid(`${files[from].name} is now at position ${to + 1} of ${files.length}`);
    onMove(from, to);
  };

  /** The row under a height on the screen. */
  const rowAt = (y: number) => {
    const rows = [...(list.current?.children ?? [])];
    const i = rows.findIndex((row) => y < row.getBoundingClientRect().bottom);
    return i < 0 ? rows.length - 1 : i;
  };

  const uncounted = files.some((f) => f.pages === null);
  const pages = files.reduce((sum, f) => sum + (f.pages ?? 0), 0);
  const size = files.reduce((sum, f) => sum + f.size, 0);

  return (
    <Frame
      title="Combine files"
      width={520}
      action="Combine"
      valid={files.length >= 2}
      onSubmit={() => onDone({ bookmarks })}
      onCancel={() => onDone(null)}
      extra={<Button label="Add files…" onClick={onAdd} />}
    >
      <p id="organize-merge-help">
        The program combines the files from top to bottom. To move a file, drag it. You can also select the file and press {shortcut("Alt+Up")} or {shortcut("Alt+Down")}.
      </p>
      {files.length > 0 && (
        <ol ref={list} className="organize-files" aria-label="Files to combine" aria-describedby="organize-merge-help">
          {files.map((f, i) => (
            <li
              // The files have no identity of their own, and two may be alike.
              key={i}
              tabIndex={0}
              className={drag?.from === i ? "organize-dragged" : drag?.to === i ? "organize-target" : undefined}
              onKeyDown={(e) => {
                if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
                e.preventDefault();
                move(i, i + (e.key === "ArrowUp" ? -1 : 1));
              }}
              // Pointer events, not HTML drag and drop, which a desktop window may take for itself.
              onPointerDown={(e) => {
                if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
                e.currentTarget.setPointerCapture(e.pointerId);
                setDrag({ from: i, to: i });
              }}
              onPointerMove={(e) => drag && setDrag({ from: drag.from, to: rowAt(e.clientY) })}
              onPointerUp={() => {
                if (drag) move(drag.from, drag.to);
                setDrag(null);
              }}
              onPointerCancel={() => setDrag(null)}
            >
              <span className="organize-grip" aria-hidden="true">
                ⠿
              </span>
              <span className="organize-file-name" title={f.name}>
                {f.name}
              </span>
              <span className="organize-file-info">
                {f.pages === null ? "Page count in progress" : `${f.pages} ${f.pages === 1 ? "page" : "pages"}`},{" "}
                {formatSize(f.size)}
              </span>
              <Button label={`Remove ${f.name}`} size="sm" onClick={() => onRemove(i)}>
                Remove
              </Button>
            </li>
          ))}
        </ol>
      )}
      <p>
        {files.length} {files.length === 1 ? "file" : "files"}, {uncounted ? "at least " : ""}
        {pages} {pages === 1 ? "page" : "pages"}, {formatSize(size)}
      </p>
      {files.length < 2 && <p className="organize-error">Add two or more files.</p>}
      <CheckboxInput label="Add bookmarks for each file" value={bookmarks} onChange={setBookmarks} />
      <span className="organize-hidden" aria-live="polite">
        {said}
      </span>
    </Frame>
  );
}
