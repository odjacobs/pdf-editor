import { useEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { EngineClient } from "../../engine/client";
import { parsePages } from "../PageDialogs";
import { drawingDpi, printPages, type PrintOptions } from "./print";

/** Above this many pages the dialog warns that preparing them is slow. */
const MANY_PAGES = 200;
/** Above this many pages the dialog will not print. */
const MOST_PAGES = 2000;

type Which = "all" | "current" | "selected" | "range";

interface Props {
  engine: EngineClient;
  /** Every page of the document, sizes in PDF points. */
  pages: { width: number; height: number }[];
  /** Zero-based page being looked at. */
  current: number;
  /** Zero-based selected pages; may be empty. */
  selection: number[];
  /** Called to close the dialog: on cancel, or once the print dialog has been shown. */
  onClose: () => void;
  /** Run before the pages are drawn, and after they have gone to the system's print dialog: the document's own scripts. */
  willPrint: () => Promise<void>;
  didPrint: () => Promise<void>;
}

/** Ask what to print and how, then prepare the pages and open the print dialog. */
export function PrintDialog({ engine, pages, current, selection, onClose, willPrint, didPrint }: Props) {
  const [which, setWhich] = useState<Which>("all");
  const [range, setRange] = useState("");
  const [scale, setScale] = useState<PrintOptions["scale"]>("fit");
  const [dpi, setDpi] = useState<PrintOptions["dpi"]>(150);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState("");
  const running = useRef<AbortController | null>(null);

  // Closing the dialog, however it happens, stops the work.
  useEffect(() => () => running.current?.abort(), []);

  const parsed: number[] | string =
    which === "all"
      ? pages.map((_, i) => i)
      : which === "current"
        ? [current]
        : which === "selected"
          ? [...selection].sort((a, b) => a - b)
          : range.trim()
            ? parsePages(range, pages.length)
            : "Enter the pages to print";
  const chosen = typeof parsed === "string" ? [] : parsed;
  const tooMany = chosen.length > MOST_PAGES;
  const reduced = tooMany ? 0 : chosen.filter((i) => drawingDpi(pages[i], dpi) < dpi).length;
  const canPrint = chosen.length > 0 && !tooMany && !progress;

  const print = async () => {
    const abort = (running.current = new AbortController());
    setError("");
    setProgress({ done: 0, total: chosen.length });
    try {
      await willPrint();
      if (abort.signal.aborted) return;
      await printPages(
        engine,
        chosen.map((index) => ({ index, width: pages[index].width, height: pages[index].height })),
        { dpi, scale },
        (done, total) => setProgress({ done, total }),
        abort.signal,
      );
      onClose();
      await didPrint();
    } catch (err) {
      // A cancelled job has already been dealt with by whoever cancelled it.
      if (abort.signal.aborted) return;
      setError(`Printing failed: ${err instanceof Error ? err.message : String(err)}`);
      setProgress(null);
    }
  };

  const cancel = () => {
    if (!progress) return onClose();
    running.current?.abort();
    setProgress(null);
  };

  const preparing = progress && `Preparing page ${Math.min(progress.done + 1, progress.total)} of ${progress.total}`;

  return (
    <Dialog
      isOpen
      purpose="form"
      width={400}
      onOpenChange={(open) => {
        if (open) return;
        running.current?.abort();
        onClose();
      }}
    >
      <form
        className="modal-body"
        onSubmit={(e) => {
          e.preventDefault();
          if (canPrint) void print();
        }}
      >
        <DialogHeader title="Print" />
        <RadioList label="Pages" value={which} onChange={(value) => setWhich(value as Which)} isDisabled={!!progress}>
          <RadioListItem label="All" value="all" />
          <RadioListItem label="Current page" value="current" />
          {selection.length > 0 && <RadioListItem label="Selected pages" value="selected" />}
          <RadioListItem label="Range" value="range" />
        </RadioList>
        {which === "range" && (
          <TextInput
            label="Page range"
            description="For example 1-5, 8, 11-13"
            value={range}
            onChange={setRange}
            isDisabled={!!progress}
            status={typeof parsed === "string" ? { type: "error", message: parsed } : undefined}
          />
        )}
        <div className="modal-row">
          <Selector
            label="Page size"
            options={[
              { value: "fit", label: "Fit to paper" },
              { value: "actual", label: "Actual size" },
            ]}
            value={scale}
            onChange={(value) => setScale(value as PrintOptions["scale"])}
            isDisabled={!!progress}
          />
          <Selector
            label="Quality"
            options={[
              { value: "150", label: "Normal (150 dpi)" },
              { value: "300", label: "High (300 dpi)" },
            ]}
            value={String(dpi)}
            onChange={(value) => setDpi(value === "300" ? 300 : 150)}
            isDisabled={!!progress}
          />
        </div>
        <p>{chosen.length === 1 ? "1 page will print." : `${chosen.length} pages will print.`}</p>
        {tooMany ? (
          <p className="modal-error">
            At most {MOST_PAGES} pages can be printed at once, because each one is held in memory as a picture. Choose a
            range and print the document in parts.
          </p>
        ) : (
          chosen.length > MANY_PAGES && (
            <p>Preparing {chosen.length} pages for printing takes a while and a lot of memory.</p>
          )
        )}
        {reduced > 0 && (
          <p>
            {reduced === 1 ? "1 page is very large and" : `${reduced} pages are very large and`} will be drawn at
            less than {dpi} dpi.
          </p>
        )}
        {preparing && <ProgressBar label={preparing} value={progress.done} max={progress.total} />}
        {error && (
          <p className="modal-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-buttons">
          <Button type="submit" variant="primary" label="Print" isDisabled={!canPrint} />
          <Button label="Cancel" onClick={cancel} />
        </div>
      </form>
    </Dialog>
  );
}
