/** The pieces the organize dialogs share: the frame, lengths, colors and choices. */
import { useState, type ReactNode } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { Rgb } from "../../engine/types";
import { cssColor } from "../AnnotationLayer";
import {
  formatLength,
  parseNumber,
  sameColor,
  toPoints,
  UNIT_OPTIONS,
  type NamedColor,
  type Unit,
} from "./helpers";
import "./organize.css";

interface FrameProps {
  title: string;
  width: number;
  /** The main button. */
  action: string;
  /** Whether what is filled in can be used. */
  valid: boolean;
  onSubmit: () => void;
  onCancel: () => void;
  /** A second action, set apart on the left, such as "Remove". */
  extra?: ReactNode;
  children: ReactNode;
}

/** A modal form: Enter does the main action when it is allowed, Esc cancels. */
export function Frame({ title, width, action, valid, onSubmit, onCancel, extra, children }: FrameProps) {
  return (
    <Dialog isOpen purpose="form" width={width} maxHeight="90vh" onOpenChange={(open) => !open && onCancel()}>
      <form
        className="modal-body organize-body"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) onSubmit();
        }}
      >
        <DialogHeader title={title} />
        {children}
        <div className="modal-buttons">
          {extra && <span className="push-right">{extra}</span>}
          <Button type="submit" variant="primary" label={action} isDisabled={!valid} />
          <Button label="Cancel" onClick={onCancel} />
        </div>
      </form>
    </Dialog>
  );
}

interface LengthProps {
  label: string;
  /** The length in points; NaN while what is typed is not a number. */
  points: number;
  unit: Unit;
  onChange: (points: number) => void;
  error?: string;
  isDisabled?: boolean;
}

/**
 * A number field for a length. It holds points and shows them in `unit`,
 * rounded; the exact length is kept until something else is typed.
 */
export function LengthField({ label, points, unit, onChange, error, isDisabled }: LengthProps) {
  const [draft, setDraft] = useState<{ text: string; points: number; unit: Unit } | null>(null);
  // What was typed stands for as long as it is what the length came from.
  const typed = draft && draft.unit === unit && Object.is(draft.points, points);
  return (
    <TextInput
      label={`${label} (${unit})`}
      value={typed ? draft.text : formatLength(points, unit)}
      isDisabled={isDisabled}
      autoComplete="off"
      onChange={(text) => {
        const next = toPoints(parseNumber(text), unit);
        setDraft({ text, points: next, unit });
        onChange(next);
      }}
      status={error ? { type: "error", message: error } : undefined}
    />
  );
}

export function UnitSelect({ value, onChange }: { value: Unit; onChange: (unit: Unit) => void }) {
  return <Selector label="Units" options={UNIT_OPTIONS} value={value} onChange={(u) => onChange(u as Unit)} />;
}

interface SwatchProps {
  label: string;
  colors: NamedColor[];
  value: Rgb;
  onChange: (rgb: Rgb) => void;
}

/** Color dots like the tool rail's. A color not among them is offered as "Current color". */
export function Swatches({ label, colors, value, onChange }: SwatchProps) {
  const [first] = useState(value);
  const all = colors.some((c) => sameColor(c.rgb, first)) ? colors : [...colors, { name: "Current color", rgb: first }];
  return (
    <fieldset className="organize-swatches">
      <legend>{label}</legend>
      {all.map((c) => {
        const active = sameColor(c.rgb, value);
        return (
          <button
            key={c.name}
            type="button"
            className={`swatch${active ? " active" : ""}`}
            style={{ background: cssColor(c.rgb) }}
            aria-label={c.name}
            title={c.name}
            aria-pressed={active}
            onClick={() => onChange(c.rgb)}
          />
        );
      })}
    </fieldset>
  );
}
