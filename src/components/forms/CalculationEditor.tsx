import { useId, useRef, useState } from "react";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { FieldCalculation } from "../../engine/form-types";
import { Script } from "./FormatEditor";
import { checkFormula, escapeFieldName } from "./props";
import "./properties.css";

type Simple = Extract<FieldCalculation, { kind: "simple" }>;

const OPERATIONS: { value: Simple["op"]; label: string }[] = [
  { value: "SUM", label: "Sum" },
  { value: "PRD", label: "Product" },
  { value: "AVG", label: "Average" },
  { value: "MIN", label: "Minimum" },
  { value: "MAX", label: "Maximum" },
];

export interface CalculationEditorProps {
  value: FieldCalculation;
  initial: FieldCalculation;
  /** The names of the document's other text fields. */
  textFields: string[];
  /** The names of all its fields, which a formula may use. */
  allFields: string[];
  onChange: (calculation: FieldCalculation) => void;
  error?: string;
}

/** How a field's value is worked out from other fields. */
export function CalculationEditor({ value, initial, textFields, allFields, onChange, error }: CalculationEditorProps) {
  const simple = useRef<Simple>({ kind: "simple", op: "SUM", fields: [] });
  const formula = useRef<FieldCalculation>({ kind: "formula", formula: "" });
  if (value.kind === "simple") simple.current = value;
  if (value.kind === "formula") formula.current = value;
  const custom = initial.kind === "custom" || value.kind === "custom";
  const errorId = useId();

  return (
    <div className="fp-stack">
      <Selector
        label="Calculation"
        options={[
          { value: "none", label: "None" },
          { value: "simple", label: "One operation on fields" },
          { value: "formula", label: "Formula" },
          ...(custom ? [{ value: "custom", label: "Custom script" }] : []),
        ]}
        value={value.kind}
        onChange={(kind) =>
          onChange(
            kind === "simple" ? simple.current : kind === "formula" ? formula.current : kind === "custom" ? initial : { kind: "none" },
          )
        }
      />
      {value.kind === "simple" && (
        <Operation value={value} names={textFields} onChange={onChange} errorId={error ? errorId : undefined} />
      )}
      {value.kind === "formula" && (
        <Formula
          value={value.formula}
          names={allFields}
          onChange={(text) => onChange({ kind: "formula", formula: text })}
          errorId={error ? errorId : undefined}
        />
      )}
      {value.kind === "custom" && <Script label="Calculation script" script={value.script} />}
      {error && (
        <p id={errorId} className="fp-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function Operation({
  value,
  names,
  onChange,
  errorId,
}: {
  value: Simple;
  names: string[];
  onChange: (calculation: Simple) => void;
  errorId?: string;
}) {
  const [search, setSearch] = useState("");
  // Fields named by the calculation but no longer there can still be unticked.
  const all = [...names, ...value.fields.filter((name) => !names.includes(name))];
  const shown = all.filter((name) => name.toLowerCase().includes(search.trim().toLowerCase()));
  return (
    <>
      <Selector
        label="Operation"
        options={OPERATIONS}
        value={value.op}
        onChange={(op) => onChange({ ...value, op: op as Simple["op"] })}
      />
      <TextInput
        label="Find text fields"
        value={search}
        autoComplete="off"
        hasClear
        onChange={setSearch}
        // Enter here is not meant for Apply.
        onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
      />
      <fieldset className="fp-list" aria-describedby={errorId}>
        <legend>Fields to use</legend>
        {shown.map((name) => (
          <CheckboxInput
            key={name}
            label={names.includes(name) ? name : `${name} (not a text field in this document)`}
            value={value.fields.includes(name)}
            onChange={(on) =>
              onChange({ ...value, fields: on ? [...value.fields, name] : value.fields.filter((f) => f !== name) })
            }
          />
        ))}
        {!shown.length && <p className="fp-note">{all.length ? "The program found no fields." : "There are no other text fields."}</p>}
      </fieldset>
      <p className="fp-note" aria-live="polite">
        {value.fields.length ? `Order: ${value.fields.join(", ")}` : "No fields are selected."}
      </p>
    </>
  );
}

function Formula({
  value,
  names,
  onChange,
  errorId,
}: {
  value: string;
  names: string[];
  onChange: (formula: string) => void;
  errorId?: string;
}) {
  const id = useId();
  const box = useRef<HTMLTextAreaElement>(null);
  const problems = value.trim() ? checkFormula(value, names).problems : [];

  const insert = (name: string) => {
    const element = box.current;
    if (!element) return;
    // Sets the text and leaves the caret after what was put in.
    element.setRangeText(escapeFieldName(name), element.selectionStart, element.selectionEnd, "end");
    onChange(element.value);
    element.focus();
  };

  return (
    <>
      <div className="fp-field">
        <label htmlFor={id}>Formula</label>
        <textarea
          ref={box}
          id={id}
          className="fp-code"
          rows={3}
          spellCheck={false}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          aria-invalid={!!errorId}
          aria-describedby={[`${id}-help`, problems.length ? `${id}-problems` : "", errorId ?? ""].join(" ").trim()}
        />
        <p id={`${id}-help`} className="fp-note">
          Use + - * / ( ), numbers and field names. Example: (Price * Quantity) * 1.2
        </p>
        {problems.length > 0 && (
          <ul id={`${id}-problems`} className="fp-warning" aria-live="polite">
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        )}
      </div>
      <div className="fp-names" role="group" aria-label="Insert a field name">
        {names.map((name) => (
          <button key={name} type="button" className="fp-button" aria-label={`Insert ${name}`} onClick={() => insert(name)}>
            {name}
          </button>
        ))}
      </div>
    </>
  );
}
