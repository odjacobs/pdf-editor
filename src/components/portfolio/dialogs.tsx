import { useEffect, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { PortfolioDetails, PortfolioFieldKind, PortfolioFieldSpec, PortfolioFile, PortfolioInfo, PortfolioSort, PortfolioView } from "../../engine/types";
import { Frame } from "../organize/fields";
import { folderChain } from "./portfolio";
import "./portfolio.css";

/** Make a new portfolio from files picked from the disk. */
export function CreateDialog({ pick, onCreate, onClose }: { pick: () => Promise<File[]>; onCreate: (files: File[], title: string) => void; onClose: () => void }) {
  const [files, setFiles] = useState<File[]>([]);
  const [title, setTitle] = useState("Portfolio");
  const add = async () => {
    const more = await pick();
    if (more.length) setFiles((have) => [...have, ...more]);
  };
  return (
    <Frame title="Create a portfolio" width={520} action="Create" valid={files.length > 0 && !!title.trim()} onSubmit={() => onCreate(files, title.trim())} onCancel={onClose} extra={files.length > 0 && <Button label="Clear" onClick={() => setFiles([])} />}>
      <p>A portfolio is one PDF that keeps a set of files of any kind together.</p>
      <TextInput label="Title" value={title} onChange={setTitle} />
      <div>
        <Button label={files.length ? "Add more files…" : "Choose files…"} onClick={() => void add()} />
      </div>
      {files.length > 0 && (
        <ul className="portfolio-files" aria-label="Files to include">
          {files.map((file, i) => (
            <li key={i}>{file.name}</li>
          ))}
        </ul>
      )}
    </Frame>
  );
}

const day = (value: string | number) => String(value).slice(0, 10);

/** A file's description and its values for the columns of its own. */
export function DetailsDialog({ info, file, onApply, onClose }: { info: PortfolioInfo; file: PortfolioFile; onApply: (details: PortfolioDetails) => void; onClose: () => void }) {
  const fields = info.schema.filter((f) => f.kind === "text" || f.kind === "date" || f.kind === "number");
  const start = Object.fromEntries(
    fields.map((f) => {
      const value = file.values[f.key]?.value;
      return [f.key, value === undefined ? "" : f.kind === "date" ? day(value) : String(value)];
    }),
  );
  const [description, setDescription] = useState(file.description);
  const [values, setValues] = useState<Record<string, string>>(start);
  const wrong = (kind: PortfolioFieldKind, text: string) =>
    !text ? false : kind === "number" ? !Number.isFinite(Number(text)) : kind === "date" ? !/^\d{4}-\d\d-\d\d$/.test(text) || Number.isNaN(Date.parse(text)) : false;

  const submit = () => {
    const changed = fields.filter((f) => values[f.key] !== start[f.key]);
    onApply({
      description: description === file.description ? undefined : description,
      values: changed.length
        ? Object.fromEntries(changed.map((f) => [f.key, !values[f.key] ? null : f.kind === "number" ? Number(values[f.key]) : f.kind === "date" ? `${values[f.key]}T12:00:00Z` : values[f.key]]))
        : undefined,
    });
  };

  return (
    <Frame title={`Details of ${file.name}`} width={480} action="Apply" valid={fields.every((f) => !wrong(f.kind, values[f.key]))} onSubmit={submit} onCancel={onClose}>
      <TextInput label="Description" value={description} onChange={setDescription} />
      {fields.map((f) => (
        <TextInput
          key={f.key}
          label={f.kind === "date" ? `${f.name} (year-month-day)` : f.kind === "number" ? `${f.name} (number)` : f.name}
          value={values[f.key]}
          isDisabled={!f.editable}
          onChange={(text) => setValues((was) => ({ ...was, [f.key]: text }))}
        />
      ))}
    </Frame>
  );
}

const KINDS: { value: PortfolioFieldKind; label: string }[] = [
  { value: "text", label: "Text" },
  { value: "date", label: "Date" },
  { value: "number", label: "Number" },
  { value: "fileName", label: "File name" },
  { value: "description", label: "Description" },
  { value: "size", label: "Size" },
  { value: "created", label: "Created" },
  { value: "modified", label: "Modified" },
  { value: "compressedSize", label: "Size in the portfolio" },
];

/** The columns, how the list is sorted, and how it is first shown. */
export function ColumnsDialog({ info, onApply, onClose }: { info: PortfolioInfo; onApply: (fields: PortfolioFieldSpec[], sort: PortfolioSort[] | undefined, view: PortfolioView) => void; onClose: () => void }) {
  const [fields, setFields] = useState<(PortfolioFieldSpec & { row: number })[]>(() => info.schema.map((f, row) => ({ ...f, row })));
  const [next, setNext] = useState(info.schema.length);
  const [by, setBy] = useState(info.sort[0]?.key ?? "");
  const [ascending, setAscending] = useState(info.sort[0]?.ascending ?? true);
  const [view, setView] = useState(info.view);

  const change = (row: number, part: Partial<PortfolioFieldSpec>) => setFields((all) => all.map((f) => (f.row === row ? { ...f, ...part } : f)));
  const step = (at: number, by: number) =>
    setFields((all) => {
      const to = [...all];
      [to[at], to[at + by]] = [to[at + by], to[at]];
      return to;
    });
  const submit = () => {
    // A sort left as it was is kept whole, however many columns it goes by.
    const touched = by !== (info.sort[0]?.key ?? "") || ascending !== (info.sort[0]?.ascending ?? true);
    onApply(fields.map(({ row: _row, ...f }) => f), touched ? (by ? [{ key: by, ascending }] : []) : undefined, view);
  };

  return (
    <Frame title="Columns and sorting" width={660} action="Apply" valid={fields.every((f) => f.name.trim())} onSubmit={submit} onCancel={onClose}>
      {fields.map((f, at) => (
        <div className="portfolio-column" role="group" aria-label={`Column ${at + 1}`} key={f.row}>
          <TextInput label="Column name" isLabelHidden value={f.name} onChange={(name) => change(f.row, { name })} />
          <Selector label="Holds" isLabelHidden options={KINDS} value={f.kind} onChange={(kind) => change(f.row, { kind: kind as PortfolioFieldKind })} />
          <CheckboxInput label="Shown" value={f.visible} onChange={(visible) => change(f.row, { visible })} />
          <CheckboxInput label="Editable" value={f.editable} onChange={(editable) => change(f.row, { editable })} />
          <span className="portfolio-moves">
            <Button size="sm" label="Up" isDisabled={at === 0} onClick={() => step(at, -1)} />
            <Button size="sm" label="Down" isDisabled={at === fields.length - 1} onClick={() => step(at, 1)} />
            <Button size="sm" label="Remove" onClick={() => setFields((all) => all.filter((x) => x.row !== f.row))} />
          </span>
        </div>
      ))}
      <div>
        <Button
          label="Add a column"
          onClick={() => {
            // Named here, as the engine would name it, so that it can be sorted by before it is applied.
            const taken = new Set([...info.schema, ...fields].map((f) => f.key));
            let n = 1;
            while (taken.has(`f${n}`)) n++;
            setFields((all) => [...all, { row: next, key: `f${n}`, name: "New column", kind: "text", visible: true, editable: true }]);
            setNext(next + 1);
          }}
        />
      </div>
      <Selector label="Sort by" options={[{ value: "", label: "Nothing" }, ...fields.map((f) => ({ value: f.key!, label: f.name }))]} value={by} onChange={setBy} />
      <Selector label="Order" options={[{ value: "up", label: "Ascending" }, { value: "down", label: "Descending" }]} value={ascending ? "up" : "down"} onChange={(value) => setAscending(value === "up")} />
      <Selector
        label="When opened, show"
        options={[{ value: "details", label: "Details" }, { value: "tiles", label: "Tiles" }, { value: "hidden", label: "Only the cover page" }]}
        value={view}
        onChange={(value) => setView(value as PortfolioView)}
      />
    </Frame>
  );
}

/** Choose the folder to move things into. */
export function MoveDialog({ info, moving, onMove, onClose }: { info: PortfolioInfo; moving: number[]; onMove: (to: number | null) => void; onClose: () => void }) {
  const [to, setTo] = useState("");
  const path = (id: number) => folderChain(info.folders, id).map((f) => f.name).join(" / ");
  // A folder cannot go into itself or into what it holds.
  const options = info.folders.filter((f) => !folderChain(info.folders, f.id).some((x) => moving.includes(x.id))).map((f) => ({ value: String(f.id), label: path(f.id) }));
  return (
    <Frame title="Move to" width={420} action="Move" valid onSubmit={() => onMove(to === "" ? null : Number(to))} onCancel={onClose}>
      <Selector label="Folder" options={[{ value: "", label: "The top level" }, ...options]} value={to} onChange={setTo} />
    </Frame>
  );
}

/** Most of a text file that is shown. */
const SHOWN = 100_000;

/** A picture or a text file, looked at without saving it. */
export function PreviewDialog({ name, bytes, picture, onSave, onClose }: { name: string; bytes: Uint8Array; picture?: string; onSave: () => void; onClose: () => void }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!picture) return;
    const made = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: picture }));
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [bytes, picture]);
  return (
    <Dialog isOpen purpose="info" width={720} maxHeight="90vh" onOpenChange={(open) => !open && onClose()}>
      <div className="modal-body">
        <DialogHeader title={name} />
        {picture ? (
          <div className="portfolio-preview">{url && <img src={url} alt={name} />}</div>
        ) : (
          <pre className="portfolio-preview">
            {new TextDecoder().decode(bytes.subarray(0, SHOWN))}
            {bytes.length > SHOWN && "\n…"}
          </pre>
        )}
        <div className="modal-buttons">
          <Button label="Save…" onClick={onSave} />
          <Button variant="primary" label="Close" onClick={onClose} />
        </div>
      </div>
    </Dialog>
  );
}
