import { useEffect, useRef, useState } from "react";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { SplitBy, SplitPart } from "../../engine/organize-types";
import { Frame } from "./fields";
import { parseNumber, parseWhole } from "./helpers";

/** How many of the files are listed by name. */
const LISTED = 100;
/** How long the choice has to stand still before the app is told. */
const WAIT = 250;

export interface SplitDialogProps {
  pageCount: number;
  fileName: string;
  /** The deepest bookmark level; 0 when the document has no bookmarks. */
  maxBookmarkLevel: number;
  /** What the current choice would make, as worked out by the app; null while it is not known. */
  plan: SplitPart[] | null;
  /** The choice has changed (and can be used): work out `plan` for it. */
  onChange: (by: SplitBy) => void;
  onDone: (by: SplitBy | null) => void;
}

/** Ask how to cut the document into several files. */
export function SplitDialog({ pageCount, fileName, maxBookmarkLevel, plan, onChange, onDone }: SplitDialogProps) {
  const [kind, setKind] = useState<SplitBy["kind"]>("count");
  const [count, setCount] = useState("1");
  const [megabytes, setMegabytes] = useState("5");
  const [level, setLevel] = useState(1);

  const pages = parseWhole(count, 1, Math.max(1, pageCount));
  const bytes = Math.round(parseNumber(megabytes) * 1024 * 1024);
  const by: SplitBy | null =
    kind === "count"
      ? pages
        ? { kind, pages }
        : null
      : kind === "size"
        ? bytes > 0
          ? { kind, bytes }
          : null
        : maxBookmarkLevel
          ? { kind, level: Math.min(level, maxBookmarkLevel) }
          : null;

  // The app is told once the choice has stood still; until then `plan` is for an older one.
  const key = by ? JSON.stringify(by) : "";
  const [sent, setSent] = useState("");
  const tell = useRef(onChange);
  tell.current = onChange;
  useEffect(() => {
    if (!key) return setSent("");
    const timer = setTimeout(() => {
      tell.current(JSON.parse(key) as SplitBy);
      setSent(key);
    }, WAIT);
    return () => clearTimeout(timer);
  }, [key]);

  const current = by && sent === key ? plan : null;

  return (
    <Frame
      title="Split document"
      width={480}
      action="Split"
      valid={!!by && !!current && current.length > 1}
      onSubmit={() => onDone(by)}
      onCancel={() => onDone(null)}
    >
      <p>
        {fileName} has {pageCount} {pageCount === 1 ? "page" : "pages"}. The parts are saved as new files; this document
        is not changed.
      </p>
      <RadioList label="Split by" value={kind} onChange={(value) => setKind(value as SplitBy["kind"])}>
        <RadioListItem label="Number of pages" value="count" />
        <RadioListItem label="File size" value="size" />
        <RadioListItem
          label="Bookmarks"
          value="bookmarks"
          isDisabled={!maxBookmarkLevel}
          description={maxBookmarkLevel ? undefined : "This document has no bookmarks to split at."}
        />
      </RadioList>
      {kind === "count" && (
        <TextInput
          label="Pages in each file"
          value={count}
          onChange={setCount}
          status={pages ? undefined : { type: "error", message: `Enter a whole number from 1 to ${pageCount}` }}
        />
      )}
      {kind === "size" && (
        <TextInput
          label="Largest file size (MB)"
          description="A single page larger than this gets a file of its own."
          value={megabytes}
          onChange={setMegabytes}
          status={bytes > 0 ? undefined : { type: "error", message: "Enter a size above 0, such as 2.5" }}
        />
      )}
      {kind === "bookmarks" && maxBookmarkLevel > 0 && (
        <Selector
          label="Bookmark level"
          description="Level 1 is the top. A new file starts at each bookmark of this level or above."
          options={Array.from({ length: maxBookmarkLevel }, (_, i) => ({ value: String(i + 1), label: `Level ${i + 1}` }))}
          value={String(Math.min(level, maxBookmarkLevel))}
          onChange={(value) => setLevel(Number(value))}
        />
      )}
      {by && (
        <div role="status">
          {!current ? (
            <p>Working out the files…</p>
          ) : current.length < 2 ? (
            <p className="organize-error">This choice would make only one file. Choose a smaller part.</p>
          ) : (
            <p>{current.length} files will be made.</p>
          )}
        </div>
      )}
      {current && current.length > 0 && (
        <div className="organize-scroll" tabIndex={0} role="region" aria-label="Files that will be made">
          <table className="organize-table">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Pages</th>
              </tr>
            </thead>
            <tbody>
              {current.slice(0, LISTED).map((part, i) => (
                <tr key={i}>
                  <td>{part.name}</td>
                  <td>{part.count === 1 ? part.from + 1 : `${part.from + 1}-${part.from + part.count}`}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {current.length > LISTED && <p>and {current.length - LISTED} more</p>}
        </div>
      )}
    </Frame>
  );
}
