import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { LabelRange } from "../../engine/organize-types";
import { Frame } from "./fields";
import { parseWhole, sampleLabels } from "./helpers";

export { sampleLabels } from "./helpers";

/** The highest number a range may start at; roman numerals and letters get very long beyond it. */
const MOST = 100_000;

export interface PageLabelsDialogProps {
  ranges: LabelRange[];
  pageCount: number;
  /** Zero-based page being looked at. */
  current: number;
  /** The ranges in page order, the first from page 1. */
  onDone: (result: LabelRange[] | null) => void;
}

interface Row {
  id: number;
  /** One-based, as typed. */
  from: string;
  style: LabelRange["style"];
  prefix: string;
  start: string;
}

const STYLES: { value: LabelRange["style"]; label: string }[] = [
  { value: "decimal", label: "1, 2, 3" },
  { value: "roman", label: "i, ii, iii" },
  { value: "ROMAN", label: "I, II, III" },
  { value: "letters", label: "a, b, c" },
  { value: "LETTERS", label: "A, B, C" },
  { value: "none", label: "Prefix only" },
];

function toRows(ranges: LabelRange[]): Row[] {
  const sorted = [...ranges].sort((a, b) => a.from - b.from);
  // A PDF's numbering has to say how page 1 is numbered.
  if (sorted[0]?.from !== 0) sorted.unshift({ from: 0, style: "decimal", prefix: "", start: 1 });
  return sorted.map((r, id) => ({ id, from: String(r.from + 1), style: r.style, prefix: r.prefix, start: String(r.start) }));
}

/** Choose how the pages are numbered. */
export function PageLabelsDialog({ ranges, pageCount, current, onDone }: PageLabelsDialogProps) {
  const [rows, setRows] = useState(() => toRows(ranges));

  const read = rows.map((row) => ({
    row,
    from: parseWhole(row.from, 1, pageCount) - 1,
    start: parseWhole(row.start, 1, MOST),
  }));
  const taken = (from: number) => read.filter((r) => r.from === from).length > 1;
  const valid = read.every((r) => r.from >= 0 && !taken(r.from) && r.start >= 1);
  const sorted = read.filter((r) => r.from >= 0).sort((a, b) => a.from - b.from);

  const change = (id: number, patch: Partial<Row>) =>
    setRows((all) => all.map((r) => (r.id === id ? { ...r, ...patch } : r)));

  const sample = ({ row, from, start }: (typeof read)[number]) => {
    if (from < 0 || !start) return "";
    const next = sorted.find((r) => r.from > from)?.from ?? pageCount;
    const length = next - from;
    const labels = sampleLabels({ from, style: row.style, prefix: row.prefix, start }, Math.min(3, length));
    // "Prefix only" with no prefix numbers nothing.
    return labels.some(Boolean) ? labels.join(", ") + (length > 3 ? "…" : "") : "(blank)";
  };

  /** A new range starts at the current page, or at the first page that has none. */
  const free = () => {
    const used = new Set(read.map((r) => r.from));
    if (!used.has(current)) return current;
    for (let p = 0; p < pageCount; p++) if (!used.has(p)) return p;
    return null;
  };

  return (
    <Frame
      title="Number pages"
      width={720}
      action="Apply"
      valid={valid}
      onSubmit={() =>
        onDone(sorted.map(({ row, from, start }) => ({ from, style: row.style, prefix: row.prefix, start })))
      }
      onCancel={() => onDone(null)}
    >
      <p>Each range sets the page numbers from its first page to the start of the next range.</p>
      <div className="organize-scroll">
        <table className="organize-table">
          <thead>
            <tr>
              <th scope="col">From page</th>
              <th scope="col">Style</th>
              <th scope="col">Prefix</th>
              <th scope="col">Start at</th>
              <th scope="col">Sample</th>
              <th scope="col">
                <span className="organize-hidden">Remove</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {read.map((r, i) => {
              const { row } = r;
              const name = `range ${i + 1}`;
              const fromError = !(r.from >= 0)
                ? `Type a number from 1 to ${pageCount}.`
                : taken(r.from)
                  ? "A different range starts at this page."
                  : null;
              return (
                <tr key={row.id}>
                  <td>
                    <TextInput
                      label={`First page of ${name}`}
                      isLabelHidden
                      width={90}
                      // Page 1 must always have a range.
                      isDisabled={row.id === 0}
                      value={row.from}
                      onChange={(from) => change(row.id, { from })}
                      status={fromError ? { type: "error", message: fromError } : undefined}
                    />
                  </td>
                  <td>
                    <Selector
                      label={`Style of ${name}`}
                      isLabelHidden
                      options={STYLES}
                      value={row.style}
                      onChange={(style) => change(row.id, { style: style as LabelRange["style"] })}
                    />
                  </td>
                  <td>
                    <TextInput
                      label={`Prefix of ${name}`}
                      isLabelHidden
                      width={100}
                      value={row.prefix}
                      onChange={(prefix) => change(row.id, { prefix })}
                    />
                  </td>
                  <td>
                    <TextInput
                      label={`Start number of ${name}`}
                      isLabelHidden
                      width={90}
                      value={row.start}
                      onChange={(start) => change(row.id, { start })}
                      status={r.start ? undefined : { type: "error", message: `Type a number from 1 to ${MOST}.` }}
                    />
                  </td>
                  <td>{sample(r)}</td>
                  <td>
                    {row.id !== 0 && (
                      <Button
                        label={`Remove ${name}`}
                        size="sm"
                        onClick={() => setRows((all) => all.filter((other) => other.id !== row.id))}
                      >
                        Remove
                      </Button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div>
        <Button
          label="Add range"
          isDisabled={free() === null}
          onClick={() => {
            const from = free();
            if (from === null) return;
            const id = Math.max(...rows.map((r) => r.id)) + 1;
            setRows((all) => [...all, { id, from: String(from + 1), style: "decimal", prefix: "", start: "1" }]);
          }}
        />
      </div>
    </Frame>
  );
}
