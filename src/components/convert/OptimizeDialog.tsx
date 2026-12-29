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

const TITLE = "Decrease file size";
const ROWS: { key: Exclude<keyof SpaceUsed, "total">; label: string }[] = [
  { key: "images", label: "Images" },
  { key: "fonts", label: "Fonts" },
  { key: "content", label: "Text and graphics" },
  { key: "annotations", label: "Comments and form fields" },
  { key: "structure", label: "Bookmarks and structure" },
  { key: "attachments", label: "Attachments" },
  { key: "metadata", label: "Document information" },
  { key: "overhead", label: "File index" },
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
          <th scope="col">Content</th>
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
          <td>Total</td>
          <td>{sizeText(before.total)}</td>
          <td>{after ? sizeText(after.total) : ""}</td>
        </tr>
      </tfoot>
    </table>
  );
}

function Optimize({ space, onOptimize, working, result, onSave, onClose }: OptimizeDialogProps) {
  const [pictures, setPictures] = useState<Pictures>("screen");
  const [scans, setScans] = useState(true);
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
            <ProgressBar label="File size decrease in progress" isIndeterminate />
          ) : (
            <>
              <p role="status">
                {saved > 0
                  ? `The new size is ${sizeText(result.after.total)}. The old size was ${sizeText(result.before.total)}. The decrease is ${Math.round((saved / result.before.total) * 100)}%.`
                  : `The size did not decrease: ${sizeText(result.after.total)}, compared with ${sizeText(result.before.total)}. With these settings, this file is already approximately as small as possible.`}
                {result.images > 0 && ` The program decreased the size of ${plural(result.images, "image")}.`}
                {result.fonts > 0 && ` The program removed unused characters from ${plural(result.fonts, "font")}.`}
              </p>
              <Table before={result.before} after={result.after} />
              <p className="convert-note">The open document did not change. Save the smaller copy as a new file.</p>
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
      scans: scans && pictures !== "keep",
      subsetFonts: fonts,
      removeUnused: unused,
      discard: { thumbnails: extras, privateData: extras, alternateImages: extras, metadata, bookmarks, attachments },
      flatten: flatten ? { forms: true, comments: true } : undefined,
    });
  return (
    <Frame title={TITLE} width={620} action="Decrease" valid={!!space} onSubmit={submit} onCancel={onClose}>
      {space ? <Table before={space} /> : <ProgressBar label="File measurement in progress" isIndeterminate />}
      <Selector
        label="Images"
        description="The program decreases images that have more detail than this. It stores photographs as JPEG."
        options={[
          { value: "keep", label: "Do not change" },
          { value: "print", label: "For print (300 pixels per inch)" },
          { value: "screen", label: "For the screen (150 pixels per inch)" },
          { value: "small", label: "Smallest readable (96 pixels per inch)" },
        ]}
        value={pictures}
        onChange={(value) => setPictures(value as Pictures)}
      />
      <div className="convert-columns">
        <CheckboxInput
          label="Store scanned text in black and white"
          description="The text stays sharp. Pages with color stay in color. Pages with gray areas stay in gray."
          value={scans && pictures !== "keep"}
          isDisabled={pictures === "keep"}
          onChange={setScans}
        />
        <CheckboxInput label="Remove unused characters from fonts" value={fonts} onChange={setFonts} />
        <CheckboxInput label="Remove unused data" description="Also keep only one copy of duplicate data" value={unused} onChange={setUnused} />
        <CheckboxInput label="Remove page thumbnails and private data of other programs" value={extras} onChange={setExtras} />
        <CheckboxInput label="Remove document information" description="Title, author, dates" value={metadata} onChange={setMetadata} />
        <CheckboxInput label="Remove bookmarks" value={bookmarks} onChange={setBookmarks} />
        <CheckboxInput label="Remove attachments" value={attachments} onChange={setAttachments} />
        <CheckboxInput label="Flatten comments and form fields" description="They become part of the page. You cannot change them after this." value={flatten} onChange={setFlatten} />
      </div>
    </Frame>
  );
}
