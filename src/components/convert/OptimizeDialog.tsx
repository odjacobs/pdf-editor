import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { Selector } from "@astryxdesign/core/Selector";
import type { OptimizeOptions, OptimizeResult, SpaceUsed } from "../../engine/types";
import { Frame } from "../organize/fields";
import { plural, sizeText } from "./convert";
import "./convert.css";

export interface OptimizeDialogProps {
  open: boolean;
  /** What takes up the file's room now; null while it is being measured. */
  space: SpaceUsed | null;
  onOptimize: (options: OptimizeOptions) => void;
  working: boolean;
  result?: OptimizeResult;
  onSave: () => void;
  onClose: () => void;
}

/** Make the file smaller: see what takes up its room, choose what to give up, and save the result as a new file. */
export function OptimizeDialog(props: OptimizeDialogProps) {
  return props.open ? <Optimize {...props} /> : null;
}

const TITLE = "Reduce file size";
const ROWS: { key: Exclude<keyof SpaceUsed, "total">; label: string }[] = [
  { key: "images", label: "Pictures" },
  { key: "fonts", label: "Fonts" },
  { key: "content", label: "Text and drawing" },
  { key: "annotations", label: "Comments and form fields" },
  { key: "structure", label: "Bookmarks and structure" },
  { key: "attachments", label: "Attached files" },
  { key: "metadata", label: "Details about the document" },
  { key: "overhead", label: "The file's own index" },
];

type Pictures = "keep" | "print" | "screen" | "small";
const PICTURES: Record<Exclude<Pictures, "keep">, Pick<OptimizeOptions, "downsample" | "jpegQuality" | "bitonalTo">> = {
  print: { downsample: { above: 450, to: 300 }, jpegQuality: 85, bitonalTo: 600 },
  screen: { downsample: { above: 225, to: 150 }, jpegQuality: 75, bitonalTo: 300 },
  small: { downsample: { above: 144, to: 96 }, jpegQuality: 55, bitonalTo: 200 },
};

function Table({ before, after }: { before: SpaceUsed; after?: SpaceUsed }) {
  const share = (n: number, of: number) => (of ? `${Math.round((n / of) * 100)}%` : "");
  return (
    <table className="convert-space">
      <thead>
        <tr>
          <th scope="col">What</th>
          <th scope="col">{after ? "Before" : "Size"}</th>
          <th scope="col">{after ? "After" : "Share"}</th>
        </tr>
      </thead>
      <tbody>
        {ROWS.filter(({ key }) => before[key] > 0 || (after?.[key] ?? 0) > 0).map(({ key, label }) => (
          <tr key={key}>
            <td>{label}</td>
            <td>{sizeText(before[key])}</td>
            <td>{after ? sizeText(after[key]) : share(before[key], before.total)}</td>
          </tr>
        ))}
      </tbody>
      <tfoot>
        <tr>
          <td>The whole file</td>
          <td>{sizeText(before.total)}</td>
          <td>{after ? sizeText(after.total) : ""}</td>
        </tr>
      </tfoot>
    </table>
  );
}

function Optimize({ space, onOptimize, working, result, onSave, onClose }: OptimizeDialogProps) {
  const [pictures, setPictures] = useState<Pictures>("screen");
  const [fonts, setFonts] = useState(true);
  const [unused, setUnused] = useState(true);
  const [extras, setExtras] = useState(true);
  const [metadata, setMetadata] = useState(false);
  const [bookmarks, setBookmarks] = useState(false);
  const [attachments, setAttachments] = useState(false);
  const [flatten, setFlatten] = useState(false);

  if (working || result) {
    const saved = result ? result.before.total - result.after.total : 0;
    return (
      <Dialog isOpen purpose="form" width={560} maxHeight="90vh" onOpenChange={(open) => !open && !working && onClose()}>
        <div className="modal-body organize-body">
          <DialogHeader title={TITLE} />
          {!result ? (
            <ProgressBar label="Making the file smaller…" isIndeterminate />
          ) : (
            <>
              <p role="status">
                {saved > 0
                  ? `${sizeText(result.after.total)}, down from ${sizeText(result.before.total)}: ${Math.round((saved / result.before.total) * 100)}% smaller.`
                  : `No smaller: ${sizeText(result.after.total)}, from ${sizeText(result.before.total)}. This file is already about as small as these settings make it.`}
                {result.images > 0 && ` ${plural(result.images, "picture")} made smaller.`}
                {result.fonts > 0 && ` ${plural(result.fonts, "font")} cut down.`}
              </p>
              <Table before={result.before} after={result.after} />
              <p className="convert-note">The open document is as it was. Save the smaller one as a file of its own.</p>
            </>
          )}
          <div className="modal-buttons">
            {result && saved > 0 && <Button variant="primary" label="Save as…" onClick={onSave} />}
            <Button label={result ? "Close" : "Cancel"} isDisabled={working} onClick={onClose} />
          </div>
        </div>
      </Dialog>
    );
  }

  const submit = () =>
    onOptimize({
      ...(pictures === "keep" ? {} : PICTURES[pictures]),
      subsetFonts: fonts,
      removeUnused: unused,
      discard: { thumbnails: extras, privateData: extras, alternateImages: extras, metadata, bookmarks, attachments },
      flatten: flatten ? { forms: true, comments: true } : undefined,
    });
  return (
    <Frame title={TITLE} width={620} action="Reduce" valid={!!space} onSubmit={submit} onCancel={onClose}>
      {space ? <Table before={space} /> : <ProgressBar label="Seeing what takes up the room…" isIndeterminate />}
      <Selector
        label="Pictures"
        description="Pictures with more detail than this are brought down to it; photographs are stored as JPEG"
        options={[
          { value: "keep", label: "Leave as they are" },
          { value: "print", label: "Good for printing (300 pixels per inch)" },
          { value: "screen", label: "Good for reading on screen (150 pixels per inch)" },
          { value: "small", label: "As small as can be read (96 pixels per inch)" },
        ]}
        value={pictures}
        onChange={(value) => setPictures(value as Pictures)}
      />
      <div className="convert-columns">
        <CheckboxInput label="Cut fonts down to the characters used" value={fonts} onChange={setFonts} />
        <CheckboxInput label="Remove what nothing uses" description="And keep one copy of what is there twice" value={unused} onChange={setUnused} />
        <CheckboxInput label="Remove page thumbnails and other programs' private data" value={extras} onChange={setExtras} />
        <CheckboxInput label="Remove details about the document" description="Title, author, dates" value={metadata} onChange={setMetadata} />
        <CheckboxInput label="Remove bookmarks" value={bookmarks} onChange={setBookmarks} />
        <CheckboxInput label="Remove attached files" value={attachments} onChange={setAttachments} />
        <CheckboxInput label="Flatten comments and form fields" description="They become part of the page and can no longer be changed" value={flatten} onChange={setFlatten} />
      </div>
    </Frame>
  );
}
