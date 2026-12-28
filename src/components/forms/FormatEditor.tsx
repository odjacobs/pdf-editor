import { useId, useRef, useState } from "react";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { FieldFormat, NumberSeparators } from "../../engine/form-types";
import { DATE_PATTERNS, formatPattern, TIME_PATTERNS } from "./props";
import "./properties.css";

type Kind = FieldFormat["kind"];
type NumberFormat = Extract<FieldFormat, { kind: "number" }>;

const SEPARATORS: { value: NumberSeparators; label: string }[] = [
  { value: "comma-dot", label: "1,234.56" },
  { value: "plain-dot", label: "1234.56" },
  { value: "dot-comma", label: "1.234,56" },
  { value: "plain-comma", label: "1234,56" },
  { value: "apostrophe-dot", label: "1'234.56" },
];
const NEGATIVES: { value: NumberFormat["negative"]; label: string }[] = [
  { value: "minus", label: "-1,234.56" },
  { value: "red", label: "1,234.56 in red" },
  { value: "brackets", label: "(1,234.56)" },
  { value: "red-brackets", label: "(1,234.56) in red" },
];
const DECIMALS = Array.from({ length: 11 }, (_, n) => ({ value: String(n), label: String(n) }));

const FRESH: Record<Exclude<Kind, "custom">, FieldFormat> = {
  none: { kind: "none" },
  number: { kind: "number", decimals: 2, separators: "comma-dot", currency: "", currencyFirst: true, negative: "minus" },
  percent: { kind: "percent", decimals: 2, separators: "comma-dot" },
  date: { kind: "date", pattern: "yyyy-mm-dd" },
  time: { kind: "time", pattern: "HH:MM" },
  special: { kind: "special", what: "zip" },
};

export interface FormatEditorProps {
  value: FieldFormat;
  /** What the field had; a script it had can be gone back to. */
  initial: FieldFormat;
  onChange: (format: FieldFormat) => void;
  preview?: (format: FieldFormat, sample: string) => string;
  error?: string;
}

/** How a field shows what was typed into it. */
export function FormatEditor({ value, initial, onChange, preview, error }: FormatEditorProps) {
  const [today] = useState(() => new Date());
  // Each category keeps its settings while another is looked at.
  const kept = useRef<Partial<Record<Kind, FieldFormat>>>({ [initial.kind]: initial });
  kept.current[value.kind] = value;

  const custom = initial.kind === "custom" || value.kind === "custom";
  const categories: { value: Kind; label: string }[] = [
    { value: "none", label: "None" },
    { value: "number", label: "Number" },
    { value: "percent", label: "Percentage" },
    { value: "date", label: "Date" },
    { value: "time", label: "Time" },
    { value: "special", label: "Special" },
    ...(custom ? [{ value: "custom" as const, label: "Custom" }] : []),
  ];

  return (
    <div className="fp-stack">
      <Selector
        label="Category"
        options={categories}
        value={value.kind}
        onChange={(kind) => onChange(kept.current[kind as Kind] ?? FRESH[kind as keyof typeof FRESH])}
      />
      {(value.kind === "number" || value.kind === "percent") && (
        <div className="fp-pair">
          <Selector
            label="Decimal places"
            options={DECIMALS}
            value={String(value.decimals)}
            onChange={(n) => onChange({ ...value, decimals: Number(n) })}
          />
          <Selector
            label="Separator style"
            options={SEPARATORS}
            value={value.separators}
            onChange={(s) => onChange({ ...value, separators: s as NumberSeparators })}
          />
        </div>
      )}
      {value.kind === "number" && (
        <>
          <div className="fp-pair">
            <TextInput
              label="Currency symbol"
              value={value.currency}
              autoComplete="off"
              onChange={(currency) => onChange({ ...value, currency })}
            />
            <Selector
              label="Symbol position"
              options={[
                { value: "before", label: "Before the number" },
                { value: "after", label: "After the number" },
              ]}
              value={value.currencyFirst ? "before" : "after"}
              onChange={(v) => onChange({ ...value, currencyFirst: v === "before" })}
            />
          </div>
          <Selector
            label="Negative numbers"
            options={NEGATIVES}
            value={value.negative}
            onChange={(n) => onChange({ ...value, negative: n as NumberFormat["negative"] })}
          />
        </>
      )}
      {(value.kind === "date" || value.kind === "time") && (
        <PatternChoice
          key={value.kind}
          label={value.kind === "date" ? "Date pattern" : "Time pattern"}
          patterns={value.kind === "date" ? DATE_PATTERNS : TIME_PATTERNS}
          today={today}
          pattern={value.pattern}
          error={error}
          onChange={(pattern) => onChange({ kind: value.kind, pattern })}
        />
      )}
      {value.kind === "special" && (
        <Selector
          label="Kind"
          options={[
            { value: "zip", label: "ZIP code" },
            { value: "zip4", label: "ZIP+4" },
            { value: "phone", label: "Phone number" },
            { value: "ssn", label: "Social security number" },
          ]}
          value={value.what}
          onChange={(what) => onChange({ kind: "special", what: what as "zip" })}
        />
      )}
      {value.kind === "custom" && <Script label="Format script" script={value.script} />}
      {preview && value.kind !== "none" && value.kind !== "custom" && !error && (
        <Sample format={value} preview={preview} today={today} />
      )}
    </div>
  );
}

function PatternChoice({
  label,
  patterns,
  today,
  pattern,
  error,
  onChange,
}: {
  label: string;
  patterns: string[];
  today: Date;
  pattern: string;
  error?: string;
  onChange: (pattern: string) => void;
}) {
  const [own, setOwn] = useState(!patterns.includes(pattern));
  return (
    <>
      <Selector
        label={label}
        options={[
          ...patterns.map((p) => ({ value: p, label: `${formatPattern(today, p)}  (${p})` })),
          { value: "", label: "Custom pattern" },
        ]}
        value={own ? "" : pattern}
        onChange={(p) => {
          setOwn(!p);
          if (p) onChange(p);
        }}
      />
      {own && (
        <>
          <TextInput
            label="Custom pattern"
            description={pattern.trim() ? `Today shows as ${formatPattern(today, pattern)}` : undefined}
            value={pattern}
            autoComplete="off"
            hasSpellCheck={false}
            onChange={onChange}
            status={error ? { type: "error", message: error } : undefined}
          />
          <PatternHelp />
        </>
      )}
    </>
  );
}

const PatternHelp = () => (
  <p className="fp-note">Letters: d = day, m = month, y = year, h or H = hour, M = minute, s = second, t = am or pm. Repeat a letter for a longer form.</p>
);

function Sample({
  format,
  preview,
  today,
}: {
  format: FieldFormat;
  preview: (format: FieldFormat, sample: string) => string;
  today: Date;
}) {
  const [negative, setNegative] = useState(false);
  const sample =
    format.kind === "number"
      ? negative
        ? "-1234.567"
        : "1234.567"
      : format.kind === "percent"
        ? "0.12345"
        : format.kind === "date" || format.kind === "time"
          ? formatPattern(today, format.pattern)
          : format.kind === "special" && format.what === "zip"
            ? "12345"
            : format.kind === "special" && format.what === "phone"
              ? "5551234567"
              : "123456789";
  const red = negative && format.kind === "number" && format.negative.startsWith("red");
  return (
    <>
      {format.kind === "number" && <CheckboxInput label="Show a negative sample" value={negative} onChange={setNegative} />}
      <p className="fp-sample" aria-live="polite">
        Sample: {sample} shows as <output className={red ? "fp-red" : undefined}>{preview(format, sample)}</output>
      </p>
    </>
  );
}

/** A script that is kept and shown but not changed or run here. */
export function Script({ label, script }: { label: string; script: string }) {
  const id = useId();
  return (
    <div className="fp-field">
      <label htmlFor={id}>{label}</label>
      <textarea id={id} className="fp-code" readOnly rows={6} value={script} aria-describedby={`${id}-note`} />
      <p id={`${id}-note`} className="fp-note">
        This editor did not create this script. It keeps the script in the file, but does not run it.
      </p>
    </div>
  );
}
