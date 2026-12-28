import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import type { EngineClient } from "../../engine/client";
import type { DocumentProperties } from "../../engine/types";
import { formatDate, formatSize } from "./format";
import { useLoaded } from "./useLoaded";
import "./panels.css";

interface Props {
  engine: EngineClient;
  fileName: string;
  /** In bytes; null when not known. */
  fileSize: number | null;
  /** The first page, in points; null when not known. */
  pageSize: { width: number; height: number } | null;
  onClose: () => void;
}

/** A page size in points as "8.50 × 11.00 in (216 × 279 mm)". */
function formatPageSize({ width, height }: { width: number; height: number }): string {
  const inches = (points: number) => (points / 72).toFixed(2);
  const mm = (points: number) => ((points / 72) * 25.4).toFixed(0);
  return `${inches(width)} × ${inches(height)} in (${mm(width)} × ${mm(height)} mm)`;
}

const yesNo = (value: boolean) => (value ? "Yes" : "No");

/** The table's rows. A value that is missing shows as a dash. */
function rows(data: DocumentProperties, { fileName, fileSize, pageSize }: Props): [string, string | null][] {
  return [
    ["File", fileName],
    ["Title", data.title],
    ["Author", data.author],
    ["Subject", data.subject],
    ["Keywords", data.keywords],
    ["Created", formatDate(data.created, true)],
    ["Modified", formatDate(data.modified, true)],
    ["Application", data.creator],
    ["PDF producer", data.producer],
    ["PDF version", data.version],
    ["File size", fileSize === null ? null : formatSize(fileSize)],
    ["Page size", pageSize && formatPageSize(pageSize)],
    ["Number of pages", data.pageCount.toLocaleString()],
    ["Security", data.encrypted ? "Password protection" : "None"],
    ["Tagged PDF", yesNo(data.tagged)],
    ["Form", yesNo(data.hasForm)],
  ];
}

/** What the document says about itself, to read only. */
export function PropertiesDialog(props: Props) {
  const { data, error } = useLoaded(props.engine, (e) => e.call("properties"), 0);

  return (
    <Dialog isOpen purpose="info" width={460} onOpenChange={(open) => !open && props.onClose()}>
      <div className="modal-body">
        <DialogHeader title="Document properties" />
        {error ? (
          <p className="panel-error" role="alert">
            The program cannot read the properties: {error}
          </p>
        ) : !data ? (
          <p role="status">The program reads the properties…</p>
        ) : (
          <table className="panel-properties">
            <tbody>
              {rows(data, props).map(([label, value]) => (
                <tr key={label}>
                  <th scope="row">{label}</th>
                  <td>{value || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="modal-buttons">
          <Button variant="primary" label="Close" onClick={props.onClose} />
        </div>
      </div>
    </Dialog>
  );
}
