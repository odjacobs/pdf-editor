import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { Selector } from "@astryxdesign/core/Selector";
import type { OcrLanguage, OcrPlan } from "../../engine/types";
import { Frame } from "../organize/fields";
import { PageRangeField, type PageChoice } from "../organize/PageRangeField";
import { resolveRanges } from "../organize/helpers";
import { pagesOf, plural } from "./convert";
import "./convert.css";

export interface OcrDialogProps {
  open: boolean;
  pageCount: number;
  current: number;
  languages: { code: OcrLanguage; name: string }[];
  /** Which of these pages want reading. */
  plan: (pages: number[]) => Promise<OcrPlan>;
  onRead: (pages: number[], language: OcrLanguage) => void;
  /** While reading: how many pages are done, of how many. */
  progress?: { done: number; total: number };
  onStop: () => void;
  /** Once read: how many pages, and how many words were found on them. */
  result?: { pages: number; words: number; stopped: boolean };
  onClose: () => void;
}

/** Read the text of scanned pages, so that it can be searched, selected and copied. */
export function OcrDialog(props: OcrDialogProps) {
  return props.open ? <Ocr {...props} /> : null;
}

const TITLE = "Recognize text";

function Ocr({ pageCount, current, languages, plan, onRead, progress, onStop, result, onClose }: OcrDialogProps) {
  const [choice, setChoice] = useState<PageChoice>({ which: "all", text: "", subset: "all" });
  const [language, setLanguage] = useState(languages[0]?.code ?? "eng");
  /** What was found for a choice of pages, kept with the choice it is of. */
  const [found, setFound] = useState<{ of: string; plan: OcrPlan } | null>(null);
  const [looking, setLooking] = useState(false);
  const ranges = resolveRanges(choice, pageCount, current);
  const key = JSON.stringify(choice) + current;
  const known = found?.of === key ? found.plan : null;

  if (progress || result) {
    return (
      <Dialog isOpen purpose="form" width={480} maxHeight="90vh" onOpenChange={(open) => !open && (result ? onClose() : undefined)}>
        <div className="modal-body organize-body">
          <DialogHeader title={TITLE} />
          {result ? (
            <p role="status">
              {result.words
                ? `The program found ${plural(result.words, "word")} on ${plural(result.pages, "page")}.${result.stopped ? " You stopped the operation before the end." : ""} The text is now on the pages, behind the image. You can search, select and copy it. Undo removes it.`
                : result.stopped
                  ? "You stopped the operation before the program read a page. Nothing changed."
                  : "The program found no words on these pages. Nothing changed."}
            </p>
          ) : (
            <ProgressBar label={`Page ${Math.min(progress!.done + 1, progress!.total)} of ${progress!.total}`} value={progress!.done} max={progress!.total} hasValueLabel />
          )}
          <div className="modal-buttons">{result ? <Button variant="primary" label="Close" onClick={onClose} /> : <Button label="Stop" onClick={onStop} />}</div>
        </div>
      </Dialog>
    );
  }

  const look = async () => {
    if ("error" in ranges) return;
    setLooking(true);
    try {
      setFound({ of: key, plan: await plan(pagesOf(ranges, pageCount)) });
    } finally {
      setLooking(false);
    }
  };
  const submit = () => {
    if (known?.pages.length) onRead(known.pages, language);
    else void look();
  };
  return (
    <Frame title={TITLE} width={520} action={known?.pages.length ? `Read ${plural(known.pages.length, "page")}` : "Find pages to read"} valid={!("error" in ranges) && !looking && !(known && !known.pages.length)} onSubmit={submit} onCancel={onClose}>
      <p className="convert-note">The program finds the words in scanned pages and in images of text. It adds them to the page as invisible text that you can search. All of this occurs on this computer. The program sends no data.</p>
      <PageRangeField value={choice} onChange={setChoice} pageCount={pageCount} current={current} />
      <Selector label="Language of the text" options={languages.map(({ code, name }) => ({ value: code, label: name }))} value={language} onChange={setLanguage} />
      {known && (
        <p role="status">
          {known.pages.length ? `${plural(known.pages.length, "page")} to read.` : "It is not necessary to read these pages."}
          {known.withText.length > 0 && ` ${plural(known.withText.length, "page")} already ${known.withText.length === 1 ? "has" : "have"} text. The program does not change ${known.withText.length === 1 ? "it" : "them"}.`}
        </p>
      )}
    </Frame>
  );
}
