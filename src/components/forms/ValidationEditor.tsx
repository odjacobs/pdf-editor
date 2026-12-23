import { useRef, useState } from "react";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { FieldValidation } from "../../engine/form-types";
import { parseNumber } from "../organize/helpers";
import { Script } from "./FormatEditor";
import "./properties.css";

export interface ValidationEditorProps {
  value: FieldValidation;
  initial: FieldValidation;
  /** Whether the format is Number or Percentage, which a range needs. */
  numeric: boolean;
  onChange: (validation: FieldValidation) => void;
  error?: string;
}

/** What a field accepts. */
export function ValidationEditor({ value, initial, numeric, onChange, error }: ValidationEditorProps) {
  const range = useRef(value.kind === "range" ? value : ({ kind: "range", min: null, max: null } as const));
  if (value.kind === "range") range.current = value;
  const custom = initial.kind === "custom" || value.kind === "custom";

  return (
    <div className="fp-stack">
      <Selector
        label="Validation"
        options={[
          { value: "none", label: "None" },
          ...(numeric || value.kind === "range" ? [{ value: "range", label: "Number in a range" }] : []),
          ...(custom ? [{ value: "custom", label: "Custom script" }] : []),
        ]}
        value={value.kind}
        onChange={(kind) => onChange(kind === "range" ? range.current : kind === "custom" ? initial : { kind: "none" })}
      />
      {!numeric && (
        <p className="fp-note">A number range can be checked only when the Format is Number or Percentage.</p>
      )}
      {value.kind === "range" && (
        <div className="fp-pair">
          <Limit
            label="From"
            value={value.min}
            disabled={!numeric}
            error={error}
            onChange={(min) => onChange({ ...value, min })}
          />
          <Limit
            label="To"
            value={value.max}
            disabled={!numeric}
            error={error}
            onChange={(max) => onChange({ ...value, max })}
          />
        </div>
      )}
      {value.kind === "custom" && <Script label="Validation script" script={value.script} />}
    </div>
  );
}

/** One side of a range: empty for none, NaN while what is typed is not a number. */
function Limit({
  label,
  value,
  disabled,
  error,
  onChange,
}: {
  label: string;
  value: number | null;
  disabled: boolean;
  error?: string;
  onChange: (value: number | null) => void;
}) {
  const [text, setText] = useState(value === null || Number.isNaN(value) ? "" : String(value));
  return (
    <TextInput
      label={label}
      placeholder="No limit"
      value={text}
      isDisabled={disabled}
      autoComplete="off"
      onChange={(typed) => {
        setText(typed);
        onChange(typed.trim() ? parseNumber(typed) : null);
      }}
      status={error ? { type: "error", message: error } : undefined}
    />
  );
}
