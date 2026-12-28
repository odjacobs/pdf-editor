import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import type { HiddenItem, RedactMark, RedactResult } from "../../engine/protect-types";
import { countPages, HIDDEN_LABELS, plural } from "./protect";
import "../organize/organize.css";
import "./protect.css";

export interface RedactApplyDialogProps {
  open: boolean;
  marks: RedactMark[];
  pageCount: number;
  /** What else the document holds, when known. */
  hidden?: HiddenItem[] | null;
  onApply: (options: { alsoRemoveHidden: boolean }) => void;
  /** Given once applied. */
  result?: RedactResult & { leftBehind: { page: number; text: string }[] };
  onClose: () => void;
}

/** Confirm applying the redaction marks, then say what was done. */
export function RedactApplyDialog(props: RedactApplyDialogProps) {
  return props.open ? <Apply {...props} /> : null;
}

function Apply({ marks, pageCount, hidden, onApply, result, onClose }: RedactApplyDialogProps) {
  // Off unless asked for: it takes away comments and attachments, which the user may want to keep.
  const [alsoRemoveHidden, setAlso] = useState(false);
  const [started, setStarted] = useState(false);
  const cautions = (hidden ?? []).flatMap((item) => HIDDEN_LABELS[item.kind].caution ?? []);

  // Not a form: Enter must not start something that cannot be undone.
  return (
    <Dialog isOpen purpose="form" width={620} maxHeight="90vh" onOpenChange={(open) => !open && onClose()}>
      <div className="modal-body organize-body">
        <DialogHeader title={result ? "Redaction results" : "Apply redactions"} />
        {result ? (
          <Result result={result} />
        ) : (
          <>
            <p>
              The program will apply {plural(marks.length, "mark")} on {plural(countPages(marks), "page")} of{" "}
              {pageCount.toLocaleString("en-US")}. It removes the content below the marks.
            </p>
            <p className="protect-warning">
              After you save and close the document, you cannot undo this. When you save, the program writes the full file
              again. This removes the earlier versions that the file contains.
            </p>
            <CheckboxInput
              label="Also remove hidden data (metadata, comments, attachments…)"
              value={alsoRemoveHidden}
              onChange={setAlso}
            />
            {hidden && !hidden.length && <p>The program found no hidden data.</p>}
            {!!hidden?.length && (
              <ul className="protect-found" aria-label="Hidden data">
                {hidden.map((item) => (
                  <li key={item.kind}>
                    {HIDDEN_LABELS[item.kind].name}: {item.count.toLocaleString("en-US")}
                  </li>
                ))}
              </ul>
            )}
            {alsoRemoveHidden && cautions.map((caution) => <p key={caution} className="protect-caution">{caution}</p>)}
            <p>
              The same words can also be in bookmarks, in comments on other pages, and in file names. Examine these also.
            </p>
          </>
        )}
        <div className="modal-buttons">
          {result ? (
            <Button variant="primary" label="Close" onClick={onClose} />
          ) : (
            <>
              <Button label="Cancel" onClick={onClose} />
              <Button
                variant="destructive"
                label={started ? "Redaction in progress" : "Apply redactions"}
                isDisabled={started || !marks.length}
                onClick={() => {
                  setStarted(true);
                  onApply({ alsoRemoveHidden });
                }}
              />
            </>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function Result({ result }: { result: NonNullable<RedactApplyDialogProps["result"]> }) {
  const { comments, links, fields } = result.alsoRemoved;
  const incomplete = result.leftBehind.length > 0;
  return (
    <>
      {incomplete && (
        <div className="protect-failed" role="alert">
          <strong>The redaction is NOT complete.</strong> This text is still in the document. Do not share the file before you
          remove this text.
          <ul tabIndex={0} aria-label="Text that remains">
            {result.leftBehind.map((left, i) => (
              <li key={i}>
                Page {left.page + 1}: {left.text}
              </li>
            ))}
          </ul>
        </div>
      )}
      <p role="status">
        The program applied {plural(result.applied, "mark")} on {plural(result.pages.length, "page")}.
      </p>
      <p>
        It also removed content that touched a redacted area: {plural(comments, "comment")}, {plural(links, "link")} and{" "}
        {plural(fields, "form field")}.
      </p>
      <p>Save the document to write the change into the file.</p>
    </>
  );
}
