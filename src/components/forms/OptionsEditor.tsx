import { useId, useRef, useState, type KeyboardEvent } from "react";
import { ArrowDown, ArrowUp, Trash2 } from "lucide-react";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import type { FieldOption } from "../../engine/form-types";
import { sortOptions } from "./props";
import "./properties.css";
import { shortcut } from "../../platform/keys";

interface Row {
  id: number;
  label: string;
  /** Empty while the export value is the label. */
  value: string;
}

export interface OptionsEditorProps {
  /** Read when the editor appears; it keeps its own rows from then on. */
  options: FieldOption[];
  defaultValue: string;
  sort: boolean;
  onChange: (change: { options?: FieldOption[]; defaultValue?: string; sort?: boolean }) => void;
  error?: string;
}

const toOptions = (rows: Row[]): FieldOption[] => rows.map((r) => ({ label: r.label, value: r.value || r.label }));

/** The choices of a drop-down or list. */
export function OptionsEditor({ options, defaultValue, sort, onChange, error }: OptionsEditorProps) {
  const [rows, setRows] = useState<Row[]>(() =>
    options.map((o, id) => ({ id, label: o.label, value: o.value === o.label ? "" : o.value })),
  );
  const [chosen, setChosen] = useState<number | null>(() => {
    const at = options.findIndex((o) => o.value === defaultValue);
    return at < 0 ? null : at;
  });
  const next = useRef(options.length);
  const table = useRef<HTMLTableElement>(null);
  const id = useId();

  const commit = (changed: Row[], selected = chosen, sorted = sort) => {
    setRows(changed);
    setChosen(selected);
    const row = changed.find((r) => r.id === selected);
    // A default that matches no item (typed text) is left as it was.
    const touched = selected !== chosen || rows.some((r) => r.id === chosen);
    onChange({
      options: toOptions(changed),
      ...(touched ? { defaultValue: row ? row.value || row.label : "" } : {}),
      sort: sorted,
    });
  };

  const change = (row: number, patch: Partial<Row>) => commit(rows.map((r) => (r.id === row ? { ...r, ...patch } : r)));

  const move = (index: number, by: number) => {
    const to = index + by;
    if (sort || to < 0 || to >= rows.length) return;
    const changed = [...rows];
    [changed[index], changed[to]] = [changed[to], changed[index]];
    commit(changed);
  };

  const keys = (e: KeyboardEvent<HTMLTableRowElement>, index: number) => {
    if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
    e.preventDefault();
    const focused = document.activeElement as HTMLElement;
    move(index, e.key === "ArrowUp" ? -1 : 1);
    // Moving a row in the page can drop the focus.
    requestAnimationFrame(() => focused.focus());
  };

  const add = () => {
    const row = next.current++;
    commit([...rows, { id: row, label: "", value: "" }]);
    requestAnimationFrame(() => table.current?.querySelector<HTMLInputElement>(`[data-row="${row}"]`)?.focus());
  };

  return (
    <div className="fp-stack">
      <div className="fp-scroll">
        <table ref={table} className="fp-table" aria-describedby={error ? `${id}-error` : `${id}-help`}>
          <caption>Items</caption>
          <thead>
            <tr>
              <th scope="col">Default</th>
              <th scope="col">Label</th>
              <th scope="col">Export value</th>
              <th scope="col">
                <span className="fp-hidden">Move or delete</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => {
              const name = `item ${i + 1}`;
              return (
                <tr key={row.id} onKeyDown={(e) => keys(e, i)}>
                  <td>
                    <input
                      type="radio"
                      name={`${id}-default`}
                      aria-label={`Set ${name} as the default`}
                      checked={chosen === row.id}
                      onChange={() => commit(rows, row.id)}
                    />
                  </td>
                  <td>
                    <input
                      className="fp-input"
                      data-row={row.id}
                      aria-label={`Label of ${name}`}
                      aria-invalid={!!error && !row.label.trim()}
                      aria-describedby={error && !row.label.trim() ? `${id}-error` : undefined}
                      value={row.label}
                      onChange={(e) => change(row.id, { label: e.target.value })}
                    />
                  </td>
                  <td>
                    <input
                      className="fp-input"
                      aria-label={`Export value of ${name}`}
                      placeholder={row.label}
                      value={row.value}
                      onChange={(e) => change(row.id, { value: e.target.value })}
                    />
                  </td>
                  <td className="fp-actions">
                    <button type="button" className="fp-button" aria-label={`Move ${name} up`} title={`Move up (${shortcut("Alt+Up")})`} disabled={sort || i === 0} onClick={() => move(i, -1)}>
                      <ArrowUp size={14} />
                    </button>
                    <button type="button" className="fp-button" aria-label={`Move ${name} down`} title={`Move down (${shortcut("Alt+Down")})`} disabled={sort || i === rows.length - 1} onClick={() => move(i, 1)}>
                      <ArrowDown size={14} />
                    </button>
                    <button
                      type="button"
                      className="fp-button"
                      aria-label={`Delete ${name}`}
                      title="Delete"
                      onClick={() =>
                        commit(
                          rows.filter((r) => r.id !== row.id),
                          chosen === row.id ? null : chosen,
                        )
                      }
                    >
                      <Trash2 size={14} />
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {error && (
        <p id={`${id}-error`} className="fp-error" role="alert">
          {error}
        </p>
      )}
      <p id={`${id}-help`} className="fp-note">
        An empty export value is the same as the label. To move an item, press {shortcut("Alt+Up")} or {shortcut("Alt+Down")}.
      </p>
      <div className="fp-row">
        <Button label="Add item" onClick={add} />
        <Button label="No default" isDisabled={chosen === null} onClick={() => commit(rows, null)} />
      </div>
      <CheckboxInput
        label="Sort items"
        value={sort}
        onChange={(on) => commit(on ? sortOptions(rows) : rows, chosen, on)}
      />
    </div>
  );
}
