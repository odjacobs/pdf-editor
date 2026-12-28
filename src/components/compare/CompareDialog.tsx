import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { CompareOptions } from "../../engine/types";
import { Frame } from "../organize/fields";
import { parseRanges } from "../organize/helpers";
import "./compare.css";

export interface CompareDialogProps {
  /** The open document's name. */
  name: string;
  pageCount: number;
  pick: () => Promise<File | null>;
  onCompare: (file: File, options: CompareOptions) => void;
  onClose: () => void;
}

/** The pages a typed range names; undefined for all of them, or what is wrong with it. */
function pagesOf(text: string, count: number): number[] | undefined | { error: string } {
  if (!text.trim()) return undefined;
  const ranges = parseRanges(text, count);
  if ("error" in ranges) return ranges;
  return ranges.flatMap(({ from, to }) => Array.from({ length: to - from + 1 }, (_, i) => from + i));
}

/** How long the other file is, is not known until it is read; this only keeps a slip of the finger from making a huge list. */
const MOST_PAGES = 100_000;

/** Choose the file to compare the open document with, and how. */
export function CompareDialog({ name, pageCount, pick, onCompare, onClose }: CompareDialogProps) {
  const [file, setFile] = useState<File | null>(null);
  const [openIs, setOpenIs] = useState<CompareOptions["openIs"]>("new");
  const [content, setContent] = useState<CompareOptions["content"]>("all");
  const [mine, setMine] = useState("");
  const [theirs, setTheirs] = useState("");
  const openPages = pagesOf(mine, pageCount);
  const otherPages = pagesOf(theirs, MOST_PAGES);
  const wrong = (pages: typeof openPages) => (pages && "error" in pages ? { type: "error" as const, message: pages.error } : undefined);

  return (
    <Frame
      title="Compare files"
      width={480}
      action="Compare"
      valid={!!file && !wrong(openPages) && !wrong(otherPages)}
      onSubmit={() => onCompare(file!, { openIs, content, openPages: openPages as number[] | undefined, otherPages: otherPages as number[] | undefined })}
      onCancel={onClose}
    >
      <div className="compare-file">
        <Button label="Select file…" onClick={() => void pick().then((chosen) => chosen && setFile(chosen))} />
        <span className={file ? "" : "compare-note"}>{file ? file.name : "No file selected"}</span>
      </div>
      <RadioList label={`The open document, ${name}, is`} value={openIs} onChange={(v) => setOpenIs(v as CompareOptions["openIs"])}>
        <RadioListItem label="The newer version" value="new" />
        <RadioListItem label="The older version" value="old" />
      </RadioList>
      <RadioList label="Compare" value={content} onChange={(v) => setContent(v as CompareOptions["content"])}>
        <RadioListItem label="Text and appearance" value="all" />
        <RadioListItem label="Text only" value="text" />
      </RadioList>
      <TextInput label="Pages of the open document" description="For all pages, leave this empty. Or type a range, for example 1-5, 8." value={mine} onChange={setMine} status={wrong(openPages)} />
      <TextInput label="Pages of the other file" description="For all pages, leave this empty." value={theirs} onChange={setTheirs} status={wrong(otherPages)} />
    </Frame>
  );
}

/** How far the comparison has got, with a way to stop it. */
export function CompareProgressDialog({ done, total, changes, onStop }: { done: number; total: number; changes: number; onStop: () => void }) {
  return (
    <Dialog isOpen purpose="form" width={420} onOpenChange={(open) => !open && onStop()}>
      <div className="modal-body">
        <DialogHeader title="Comparison in progress" />
        <ProgressBar label={total ? `${changes} ${changes === 1 ? "difference" : "differences"} found` : "The program reads the file…"} value={done} max={total || 1} hasValueLabel />
        <div className="modal-buttons">
          <Button label="Stop" onClick={onStop} />
        </div>
      </div>
    </Dialog>
  );
}
