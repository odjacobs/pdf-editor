/// The form for one step's settings, made from the step's description of them.
import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { Field, Settings, StepKind, Value } from "../../actions/types";
import type { Rgb } from "../../engine/types";
import { pickAnyFile } from "../../platform/files";
import { Swatches } from "../organize/fields";
import { INK_COLORS, PAPER_COLORS } from "../organize/helpers";

/** The most a picture kept in an action may weigh: actions are kept in the browser's storage, which is small. */
const PICTURE_LIMIT = 1_000_000;

function NumberField({ label, description, value, onChange }: { label: string; description?: string; value: number; onChange: (value: number) => void }) {
  const [text, setText] = useState(String(value));
  return (
    <TextInput
      label={label}
      description={description}
      value={text}
      autoComplete="off"
      onChange={(next) => {
        setText(next);
        onChange(next.trim() ? Number(next.replace(",", ".")) : NaN);
      }}
      status={Number.isNaN(value) ? { type: "error", message: "Type a number." } : undefined}
    />
  );
}

function PictureField({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  const [problem, setProblem] = useState("");
  const choose = async () => {
    const file = await pickAnyFile("image/png,image/jpeg,.png,.jpg,.jpeg");
    if (!file) return;
    if (file.size > PICTURE_LIMIT) return setProblem("Select an image smaller than 1 MB.");
    setProblem("");
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    onChange(btoa(binary));
  };
  return (
    <div>
      <p>
        {label}: {value ? "selected" : "none selected"}
      </p>
      <Button label="Select image…" size="sm" onClick={() => void choose()} />
      {problem && <p role="alert">{problem}</p>}
    </div>
  );
}

function One({ field, value, onChange }: { field: Field; value: Value; onChange: (value: Value) => void }) {
  switch (field.kind) {
    case "number":
      return <NumberField label={field.label} description={field.description} value={value as number} onChange={onChange} />;
    case "text":
      return field.lines ? (
        <label className="actions-lines">
          <span>{field.label}</span>
          <textarea rows={3} value={value as string} onChange={(e) => onChange(e.target.value)} />
        </label>
      ) : (
        <TextInput label={field.label} description={field.description} value={value as string} autoComplete="off" onChange={onChange} />
      );
    case "check":
      return <CheckboxInput label={field.label} description={field.description} value={value as boolean} onChange={onChange} />;
    case "choice":
      return <Selector label={field.label} options={field.options} value={value as string} onChange={(v) => onChange(v as string)} />;
    case "choices": {
      const chosen = value as string[];
      return (
        <fieldset className="actions-choices">
          <legend>{field.label}</legend>
          {field.options.map((option) => (
            <CheckboxInput
              key={option.value}
              label={option.label}
              value={chosen.includes(option.value)}
              onChange={(on) => onChange(field.options.map((o) => o.value).filter((v) => (v === option.value ? on : chosen.includes(v))))}
            />
          ))}
        </fieldset>
      );
    }
    case "color":
      return <Swatches label={field.label} colors={field.paper ? PAPER_COLORS : INK_COLORS} value={value as Rgb} onChange={onChange} />;
    case "picture":
      return <PictureField label={field.label} value={value as string} onChange={onChange} />;
  }
}

export function StepFields({ kind, settings, onChange }: { kind: StepKind; settings: Settings; onChange: (settings: Settings) => void }) {
  if (!kind.fields.length) return <p>This step has no settings.</p>;
  return (
    <div className="actions-fields">
      {kind.fields
        .filter((field) => !field.when || field.when(settings))
        .map((field) => (
          <One key={field.key} field={field} value={settings[field.key]} onChange={(value) => onChange({ ...settings, [field.key]: value })} />
        ))}
    </div>
  );
}
