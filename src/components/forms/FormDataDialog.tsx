import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import type { FormDataFormat, FormImportResult } from "../../engine/form-types";
import { Frame } from "../organize/fields";
import { plural } from "./props";
import "./properties.css";

const FORMATS: { value: FormDataFormat; label: string; about: string }[] = [
  { value: "fdf", label: "FDF", about: "Acrobat's form data format." },
  { value: "xfdf", label: "XFDF", about: "Acrobat's form data format, written as XML." },
  { value: "csv", label: "CSV", about: "One row for a spreadsheet." },
  { value: "txt", label: "Text", about: "Tab-separated text." },
  { value: "json", label: "JSON", about: "For programs." },
];

export interface FormDataDialogProps {
  open: boolean;
  mode: "export" | "import-result";
  /** What would be exported. */
  summary?: { name: string; values: string[] }[];
  onExport?: (format: FormDataFormat) => void;
  result?: FormImportResult;
  onClose: () => void;
}

/** Write what a form holds to a file, or say what filling it from one did. */
export function FormDataDialog(props: FormDataDialogProps) {
  if (!props.open) return null;
  return props.mode === "export" ? <Export {...props} /> : <ImportResult {...props} />;
}

function Export({ summary = [], onExport, onClose }: FormDataDialogProps) {
  const [format, setFormat] = useState<FormDataFormat>("fdf");
  const filled = summary.filter((f) => f.values.some((v) => v !== "")).length;
  return (
    <Frame title="Export form data" width={560} action="Export" valid={!!onExport} onSubmit={() => onExport?.(format)} onCancel={onClose}>
      <RadioList label="Format" value={format} onChange={(v) => setFormat(v as FormDataFormat)}>
        {FORMATS.map((f) => (
          <RadioListItem key={f.value} value={f.value} label={f.label} description={f.about} />
        ))}
      </RadioList>
      <p>
        {plural(filled, "field has a value", "fields have values")}, of {summary.length}.
      </p>
      <div className="fp-preview" role="region" aria-label="Names and values" tabIndex={0}>
        <table className="fp-table">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Value</th>
            </tr>
          </thead>
          <tbody>
            {summary.map((f, i) => (
              <tr key={i}>
                <th scope="row">{f.name}</th>
                <td>{f.values.join(", ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Frame>
  );
}

function ImportResult({ result, onClose }: FormDataDialogProps) {
  const set = result?.set ?? 0;
  const skipped = result?.skipped ?? [];
  return (
    <Dialog isOpen purpose="form" width={480} maxHeight="90vh" onOpenChange={(open) => !open && onClose()}>
      <div className="modal-body">
        <DialogHeader title="Import form data" />
        <p role="status">{plural(set, "field")} filled in.</p>
        {skipped.length > 0 && (
          <>
            <p>Skipped:</p>
            <ul className="fp-preview" tabIndex={0} aria-label="Skipped">
              {skipped.map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ul>
          </>
        )}
        <div className="modal-buttons">
          <Button variant="primary" label="Close" onClick={onClose} />
        </div>
      </div>
    </Dialog>
  );
}
