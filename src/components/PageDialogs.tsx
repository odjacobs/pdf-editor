import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";

/**
 * Read a page list such as "1-3, 5" into zero-based page numbers, in order
 * and without repeats. Returns a message instead when it cannot be read.
 */
export function parsePages(text: string, pageCount: number): number[] | string {
  const pages = new Set<number>();
  const parts = text.split(/[,;\s]+/).filter(Boolean);
  if (!parts.length) return "Type the pages to extract";
  for (const part of parts) {
    const match = /^(\d+)(?:\s*[-–]\s*(\d+))?$/.exec(part);
    if (!match) return `"${part}" is not a page number or a page range, for example 2-5`;
    const from = Number(match[1]);
    const to = Number(match[2] ?? match[1]);
    if (from < 1 || to > pageCount || from > to) {
      return pageCount === 1 ? "This document has only page 1" : `Pages must be between 1 and ${pageCount}`;
    }
    for (let p = from; p <= to; p++) pages.add(p - 1);
  }
  return [...pages].sort((a, b) => a - b);
}

/** Write zero-based page numbers as a list such as "1-3, 5". */
export function formatPages(pages: number[]): string {
  const out: string[] = [];
  for (let i = 0; i < pages.length; i++) {
    let j = i;
    while (j + 1 < pages.length && pages[j + 1] === pages[j] + 1) j++;
    out.push(i === j ? `${pages[i] + 1}` : `${pages[i] + 1}-${pages[j] + 1}`);
    i = j;
  }
  return out.join(", ");
}

type Place = "after" | "before" | "start" | "end";

interface InsertProps {
  pageCount: number;
  /** Zero-based page the dialog starts on. */
  initialPage: number;
  /** Called with the gap to insert at (0 is before the first page), or null. */
  onDone: (at: number | null) => void;
}

/** Ask where in the document another PDF's pages should go. */
export function InsertDialog({ pageCount, initialPage, onDone }: InsertProps) {
  const [place, setPlace] = useState<Place>("after");
  const [page, setPage] = useState(String(initialPage + 1));
  const needsPage = place === "after" || place === "before";
  const number = /^\d+$/.test(page.trim()) ? Number(page) : NaN;
  const valid = !needsPage || (number >= 1 && number <= pageCount);
  const at = place === "start" ? 0 : place === "end" ? pageCount : place === "after" ? number : number - 1;

  return (
    <Dialog isOpen purpose="form" width={400} onOpenChange={(open) => !open && onDone(null)}>
      <form
        className="modal-body"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) onDone(at);
        }}
      >
        <DialogHeader title="Insert pages" />
        <p>Select the position for the pages of the other PDF. Then select the file.</p>
        <div className="modal-row">
          <Selector
            label="Position"
            options={[
              { value: "after", label: "After page" },
              { value: "before", label: "Before page" },
              { value: "start", label: "At the beginning" },
              { value: "end", label: "At the end" },
            ]}
            value={place}
            onChange={(value) => setPlace(value as Place)}
          />
          {needsPage && (
            <TextInput
              label={`Page (1 to ${pageCount})`}
              width={130}
              value={page}
              onChange={setPage}
              status={valid ? undefined : { type: "error", message: `Type a number from 1 to ${pageCount}` }}
            />
          )}
        </div>
        <div className="modal-buttons">
          <Button type="submit" variant="primary" label="Select PDF…" isDisabled={!valid} />
          <Button label="Cancel" onClick={() => onDone(null)} />
        </div>
      </form>
    </Dialog>
  );
}

interface ExtractProps {
  pageCount: number;
  /** Zero-based pages the dialog starts with. */
  initialPages: number[];
  /** Called with the zero-based pages to extract, or null. */
  onDone: (pages: number[] | null) => void;
}

/** Ask which pages to save as a new PDF. */
export function ExtractDialog({ pageCount, initialPages, onDone }: ExtractProps) {
  const [text, setText] = useState(formatPages(initialPages));
  const parsed = parsePages(text, pageCount);
  const pages = typeof parsed === "string" ? null : parsed;

  return (
    <Dialog isOpen purpose="form" width={400} onOpenChange={(open) => !open && onDone(null)}>
      <form
        className="modal-body"
        onSubmit={(e) => {
          e.preventDefault();
          if (pages) onDone(pages);
        }}
      >
        <DialogHeader title="Extract pages" />
        <p>
          The program saves the pages as a new PDF. This document does not change. It has {pageCount}{" "}
          {pageCount === 1 ? "page" : "pages"}.
        </p>
        <TextInput
          label="Pages"
          description="For example 1-3, 5"
          value={text}
          onChange={setText}
          status={
            pages
              ? { type: "success", message: pages.length === 1 ? "1 page" : `${pages.length} pages` }
              : { type: "error", message: parsed as string }
          }
        />
        <div className="modal-buttons">
          <Button type="submit" variant="primary" label="Extract…" isDisabled={!pages} />
          <Button label="Cancel" onClick={() => onDone(null)} />
        </div>
      </form>
    </Dialog>
  );
}
