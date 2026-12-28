import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { FieldFormat, FieldProps, FieldType, FormField } from "../../engine/form-types";
import type { Rgb } from "../../engine/types";
import { cssColor } from "../AnnotationLayer";
import { INK_COLORS, PAPER_COLORS, parseNumber, sameColor, type NamedColor } from "../organize/helpers";
import { CalculationEditor } from "./CalculationEditor";
import { FormatEditor, Script } from "./FormatEditor";
import { OptionsEditor } from "./OptionsEditor";
import {
  checkName,
  diffProps,
  ERROR_TABS,
  propErrors,
  settle,
  tabsFor,
  takesRange,
  TYPE_NAMES,
  withDefaults,
  type ErrorKey,
  type NamedField,
  type TabId,
} from "./props";
import { ValidationEditor } from "./ValidationEditor";
import "./properties.css";

export interface FieldPropertiesDialogProps {
  open: boolean;
  field: FormField;
  /** Every field in the document, for calculation pickers and name clashes. */
  fieldNames: NamedField[];
  /** The engine's formatter, for live samples. */
  preview?: (format: FieldFormat, sample: string) => string;
  /** Given only what was changed. */
  onApply: (patch: Partial<FieldProps>) => void;
  onClose: () => void;
  busy?: boolean;
}

/** Set everything about a form field. */
export function FieldPropertiesDialog(props: FieldPropertiesDialogProps) {
  // Mounted anew each time it opens or turns to another field.
  return props.open ? <Properties key={`${props.field.id}:${props.field.name}`} {...props} /> : null;
}

type Change = (patch: Partial<FieldProps>) => void;

interface PanelProps {
  type: FieldType;
  draft: FieldProps;
  change: Change;
  errors: Partial<Record<ErrorKey, string>>;
}

const status = (error?: string) => (error ? ({ type: "error", message: error } as const) : undefined);

function Properties({ field, fieldNames, preview, onApply, onClose, busy }: FieldPropertiesDialogProps) {
  const [before] = useState(() => withDefaults(field));
  const [draft, setDraft] = useState<FormField>(before);
  const tabs = tabsFor(before.type);
  const [tab, setTab] = useState<TabId>("general");
  const id = useId();
  const tabList = useRef<HTMLDivElement>(null);

  const change: Change = (patch) => setDraft((d) => ({ ...d, ...patch }));
  const settled = settle(before, draft);
  const errors = propErrors(before, draft, fieldNames);
  const patch = diffProps(before, settled);
  const broken = new Set((Object.keys(errors) as ErrorKey[]).map((key) => ERROR_TABS[key]));
  const canApply = !busy && !broken.size && Object.keys(patch).length > 0;
  const panel = { type: before.type, draft, change, errors };

  const tabKeys = (e: KeyboardEvent) => {
    const at = tabs.findIndex((t) => t.id === tab);
    const to =
      e.key === "ArrowRight"
        ? (at + 1) % tabs.length
        : e.key === "ArrowLeft"
          ? (at + tabs.length - 1) % tabs.length
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? tabs.length - 1
              : -1;
    if (to < 0) return;
    e.preventDefault();
    setTab(tabs[to].id);
    tabList.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[to]?.focus();
  };

  const content: Record<TabId, ReactNode> = {
    general: <General {...panel} before={before} fieldNames={fieldNames} />,
    appearance: <Appearance {...panel} />,
    options: <Options {...panel} before={before} />,
    format: (
      <FormatEditor
        value={draft.format ?? { kind: "none" }}
        initial={before.format ?? { kind: "none" }}
        onChange={(format) => change({ format })}
        preview={preview}
        error={errors.format}
      />
    ),
    validate: (
      <ValidationEditor
        value={settled.validation ?? { kind: "none" }}
        initial={before.validation ?? { kind: "none" }}
        numeric={takesRange(draft)}
        onChange={(validation) => change({ validation })}
        error={errors.validation}
      />
    ),
    calculate: (
      <CalculationEditor
        value={draft.calculation ?? { kind: "none" }}
        initial={before.calculation ?? { kind: "none" }}
        textFields={[...new Set(fieldNames.filter((f) => f.type === "text" && f.name !== before.name).map((f) => f.name))]}
        allFields={[...new Set(fieldNames.filter((f) => f.name !== before.name).map((f) => f.name))]}
        onChange={(calculation) => change({ calculation })}
        error={errors.calculation}
      />
    ),
  };

  return (
    <Dialog isOpen purpose="form" width={640} maxHeight="90vh" onOpenChange={(open) => !open && onClose()}>
      <form
        className="modal-body fp-dialog"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (canApply) onApply(patch);
        }}
        onKeyDown={(e) => {
          // Text boxes submit by themselves; check boxes and radios do not.
          const target = e.target;
          if (e.key === "Enter" && target instanceof HTMLInputElement && (target.type === "checkbox" || target.type === "radio")) {
            e.preventDefault();
            e.currentTarget.requestSubmit();
          }
        }}
      >
        <DialogHeader title={`${TYPE_NAMES[before.type]}: ${before.name}`} />
        <div ref={tabList} className="fp-tabs" role="tablist" aria-label="Properties" onKeyDown={tabKeys}>
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              id={`${id}-tab-${t.id}`}
              aria-selected={tab === t.id}
              aria-controls={`${id}-panel-${t.id}`}
              tabIndex={tab === t.id ? 0 : -1}
              className={broken.has(t.id) ? "fp-tab fp-tab-broken" : "fp-tab"}
              onClick={() => setTab(t.id)}
            >
              {t.label}
              {broken.has(t.id) && <span className="fp-hidden"> (has an error)</span>}
            </button>
          ))}
        </div>
        {/* All stay mounted, so that what is half typed is kept. */}
        {tabs.map((t) => (
          <div
            key={t.id}
            className="fp-panel"
            role="tabpanel"
            id={`${id}-panel-${t.id}`}
            aria-labelledby={`${id}-tab-${t.id}`}
            hidden={tab !== t.id}
          >
            {content[t.id]}
          </div>
        ))}
        <div className="modal-buttons">
          {broken.size > 0 && (
            <span className="fp-error push-right" role="status">
              Correct the errors on these tabs: {tabs.filter((t) => broken.has(t.id)).map((t) => t.label).join(", ")}
            </span>
          )}
          <Button type="submit" variant="primary" label="Apply" isDisabled={!canApply} />
          <Button label="Cancel" onClick={onClose} />
        </div>
      </form>
    </Dialog>
  );
}

function General({ type, draft, change, errors, before, fieldNames }: PanelProps & { before: FormField; fieldNames: NamedField[] }) {
  const warning = checkName(draft.name, type, before.name, fieldNames).warning;
  const marked = type === "checkbox" || type === "radio";
  return (
    <div className="fp-stack">
      <TextInput
        label="Name"
        value={draft.name}
        autoComplete="off"
        hasSpellCheck={false}
        onChange={(name) => change({ name })}
        status={errors.name ? status(errors.name) : warning ? { type: "warning", message: warning } : undefined}
      />
      <TextInput
        label="Tooltip"
        description="The program shows this text when the pointer is on the field. Screen readers speak it."
        value={draft.tooltip}
        autoComplete="off"
        onChange={(tooltip) => change({ tooltip })}
      />
      <CheckboxInput label="Required" value={draft.required} onChange={(required) => change({ required })} />
      <CheckboxInput label="Read only" value={draft.readOnly} onChange={(readOnly) => change({ readOnly })} />
      <div className="fp-pair">
        <Selector
          label="Visibility"
          options={[
            { value: "visible", label: "Visible" },
            { value: "hidden", label: "Hidden" },
            { value: "no-print", label: "Visible but does not print" },
            { value: "print-only", label: "Hidden but prints" },
          ]}
          value={draft.visibility}
          onChange={(v) => change({ visibility: v as FieldProps["visibility"] })}
        />
        <Selector
          label="Rotation of contents"
          options={[0, 90, 180, 270].map((n) => ({ value: String(n), label: `${n}°` }))}
          value={String(draft.rotation)}
          onChange={(v) => change({ rotation: Number(v) as FieldProps["rotation"] })}
        />
      </div>
      {marked && (
        <TextInput
          label="Export value"
          description={
            type === "radio"
              ? "Radio buttons with the same name and different export values form one group."
              : "The value of the field when the check box is selected."
          }
          value={draft.exportValue ?? ""}
          autoComplete="off"
          onChange={(exportValue) => change({ exportValue })}
          status={status(errors.exportValue)}
        />
      )}
    </div>
  );
}

const WIDTHS = [
  { value: "0", label: "None" },
  { value: "1", label: "Thin (1)" },
  { value: "2", label: "Medium (2)" },
  { value: "3", label: "Thick (3)" },
  { value: "other", label: "Other" },
];
const MARKS: { value: NonNullable<FieldProps["checkStyle"]>; label: string; glyph: string }[] = [
  { value: "check", label: "Check mark", glyph: "✓" },
  { value: "circle", label: "Circle", glyph: "●" },
  { value: "cross", label: "Cross", glyph: "✕" },
  { value: "diamond", label: "Diamond", glyph: "◆" },
  { value: "square", label: "Square", glyph: "■" },
  { value: "star", label: "Star", glyph: "★" },
];

function Appearance({ type, draft, change, errors }: PanelProps) {
  const id = useId();
  const [otherWidth, setOtherWidth] = useState(![0, 1, 2, 3].includes(draft.borderWidth));
  return (
    <div className="fp-stack">
      <ColorChoice label="Border color" colors={INK_COLORS} value={draft.borderColor} none onChange={(borderColor) => change({ borderColor })} />
      <div className="fp-pair">
        <Selector
          label="Border width"
          options={WIDTHS}
          value={otherWidth ? "other" : String(draft.borderWidth)}
          onChange={(v) => {
            setOtherWidth(v === "other");
            if (v !== "other") change({ borderWidth: Number(v) });
          }}
          status={otherWidth ? undefined : status(errors.borderWidth)}
        />
        <Selector
          label="Border style"
          options={[
            { value: "solid", label: "Solid" },
            { value: "dashed", label: "Dashed" },
            { value: "beveled", label: "Beveled" },
            { value: "inset", label: "Inset" },
            { value: "underline", label: "Underline" },
          ]}
          value={draft.borderStyle}
          onChange={(v) => change({ borderStyle: v as FieldProps["borderStyle"] })}
        />
      </div>
      {otherWidth && (
        <NumberField label="Width in points" value={draft.borderWidth} error={errors.borderWidth} onChange={(borderWidth) => change({ borderWidth })} />
      )}
      <ColorChoice label="Fill color" colors={PAPER_COLORS} value={draft.fillColor} none onChange={(fillColor) => change({ fillColor })} />
      <div className="fp-pair">
        <Selector
          label="Font"
          options={[
            { value: "sans", label: "Sans" },
            { value: "serif", label: "Serif" },
            { value: "mono", label: "Mono" },
          ]}
          value={draft.textFont}
          onChange={(v) => change({ textFont: v as FieldProps["textFont"] })}
        />
        <div className="fp-stack">
          <CheckboxInput label="Automatic text size" value={draft.textSize === 0} onChange={(auto) => change({ textSize: auto ? 0 : 12 })} />
          {draft.textSize !== 0 && (
            <NumberField label="Text size (2 to 144)" value={draft.textSize} error={errors.textSize} onChange={(textSize) => change({ textSize })} />
          )}
        </div>
      </div>
      <ColorChoice label="Text color" colors={INK_COLORS} value={draft.textColor} onChange={(textColor) => textColor && change({ textColor })} />
      {(type === "checkbox" || type === "radio") && (
        <fieldset className="fp-marks">
          <legend>Mark style</legend>
          {MARKS.map((m) => (
            <label key={m.value}>
              <input type="radio" name={id} checked={draft.checkStyle === m.value} onChange={() => change({ checkStyle: m.value })} />
              <span aria-hidden="true">{m.glyph}</span> {m.label}
            </label>
          ))}
        </fieldset>
      )}
    </div>
  );
}

const hex = (rgb: Rgb) => `#${rgb.map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("")}`;
const fromHex = (text: string): Rgb => [1, 3, 5].map((i) => parseInt(text.slice(i, i + 2), 16) / 255) as Rgb;

/** Swatches and a custom colour, with "None" where nothing is a choice. */
function ColorChoice({
  label,
  colors,
  value,
  none,
  onChange,
}: {
  label: string;
  colors: NamedColor[];
  value: Rgb | null;
  none?: boolean;
  onChange: (rgb: Rgb | null) => void;
}) {
  return (
    <fieldset className="fp-colors">
      <legend>{label}</legend>
      {none && (
        <button type="button" className="fp-button" aria-pressed={value === null} onClick={() => onChange(null)}>
          None
        </button>
      )}
      {colors.map((c) => {
        const active = !!value && sameColor(c.rgb, value);
        return (
          <button
            key={c.name}
            type="button"
            className={active ? "swatch active" : "swatch"}
            style={{ background: cssColor(c.rgb) }}
            aria-label={c.name}
            title={c.name}
            aria-pressed={active}
            onClick={() => !active && onChange(c.rgb)}
          />
        );
      })}
      <label className="fp-custom">
        Custom
        <input type="color" value={value ? hex(value) : "#000000"} onChange={(e) => onChange(fromHex(e.target.value))} />
      </label>
    </fieldset>
  );
}

/** A number; NaN while what is typed is not one. */
function NumberField({
  label,
  value,
  error,
  onChange,
}: {
  label: string;
  value: number;
  error?: string;
  onChange: (value: number) => void;
}) {
  const [typed, setTyped] = useState<{ text: string; value: number } | null>(null);
  return (
    <TextInput
      label={label}
      // What was typed stands for as long as it is what the number came from.
      value={typed && Object.is(typed.value, value) ? typed.text : Number.isNaN(value) ? "" : String(value)}
      autoComplete="off"
      onChange={(text) => {
        const next = parseNumber(text);
        setTyped({ text, value: next });
        onChange(next);
      }}
      status={status(error)}
    />
  );
}

function Options({ type, draft, change, errors, before }: PanelProps & { before: FormField }) {
  const id = useId();
  // Turning multi-line or password on, or the limit off, ends a comb.
  const combBlocked = !draft.maxLength
    ? "To use Comb, set a character limit."
    : draft.multiline
      ? "You cannot use Comb with Multi-line."
      : draft.password
        ? "You cannot use Comb with Password."
        : null;

  if (type === "signature") {
    return <p className="fp-note">This field has no options.</p>;
  }
  if (type === "checkbox" || type === "radio") {
    return (
      <CheckboxInput label="Selected by default" value={!!draft.checkedByDefault} onChange={(checkedByDefault) => change({ checkedByDefault })} />
    );
  }
  if (type === "combo" || type === "list") {
    return (
      <div className="fp-stack">
        <OptionsEditor
          options={before.options ?? []}
          defaultValue={before.defaultValue ?? ""}
          sort={!!draft.sort}
          onChange={change}
          error={errors.options}
        />
        {type === "combo" ? (
          <CheckboxInput label="Let users type other text" value={!!draft.editable} onChange={(editable) => change({ editable })} />
        ) : (
          <CheckboxInput label="Let users select several items" value={!!draft.multiSelect} onChange={(multiSelect) => change({ multiSelect })} />
        )}
      </div>
    );
  }
  if (type === "button") return <ButtonOptions draft={draft} change={change} errors={errors} before={before} type={type} />;
  return (
    <div className="fp-stack">
      <Selector
        label="Alignment"
        options={[
          { value: "left", label: "Left" },
          { value: "center", label: "Center" },
          { value: "right", label: "Right" },
        ]}
        value={draft.align ?? "left"}
        onChange={(v) => change({ align: v as FieldProps["align"] })}
      />
      {draft.multiline ? (
        <div className="fp-field">
          <label htmlFor={id}>Default value</label>
          <textarea id={id} rows={3} value={draft.defaultValue ?? ""} onChange={(e) => change({ defaultValue: e.target.value })} />
        </div>
      ) : (
        <TextInput label="Default value" value={draft.defaultValue ?? ""} autoComplete="off" onChange={(defaultValue) => change({ defaultValue })} />
      )}
      <CheckboxInput label="Multi-line" value={!!draft.multiline} onChange={(multiline) => change({ multiline })} />
      <CheckboxInput label="Password" value={!!draft.password} onChange={(password) => change({ password })} />
      <CheckboxInput label="Scroll long text" value={!!draft.scroll} onChange={(scroll) => change({ scroll })} />
      <CheckboxInput
        label="Character limit"
        value={draft.maxLength !== 0}
        onChange={(on) => change({ maxLength: on ? before.maxLength || 10 : 0 })}
      />
      {draft.maxLength !== 0 && (
        <NumberField label="Maximum characters" value={draft.maxLength ?? NaN} error={errors.maxLength} onChange={(maxLength) => change({ maxLength })} />
      )}
      <CheckboxInput
        label="Comb of characters"
        description={combBlocked ?? "Give each character its own box. All boxes have the same width."}
        isDisabled={!!combBlocked}
        value={!combBlocked && !!draft.comb}
        onChange={(comb) => change({ comb })}
      />
    </div>
  );
}

type Action = NonNullable<FieldProps["action"]>;

function ButtonOptions({ draft, change, errors, before }: PanelProps & { before: FormField }) {
  const action: Action = draft.action ?? { kind: "none" };
  const [address, setAddress] = useState(action.kind === "uri" ? action.uri : "");
  const [page, setPage] = useState(action.kind === "page" ? String(action.page + 1) : "1");
  const toPage = (text: string): Action => ({ kind: "page", page: /^\d+$/.test(text.trim()) ? Number(text) - 1 : NaN });
  const custom = before.action?.kind === "custom";

  return (
    <div className="fp-stack">
      <TextInput label="Caption" value={draft.caption ?? ""} autoComplete="off" onChange={(caption) => change({ caption })} />
      <Selector
        label="Action"
        options={[
          { value: "none", label: "None" },
          { value: "reset", label: "Reset the form" },
          { value: "print", label: "Print" },
          { value: "uri", label: "Open a web address" },
          { value: "page", label: "Go to a page" },
          ...(custom ? [{ value: "custom", label: "Custom script" }] : []),
        ]}
        value={action.kind}
        onChange={(kind) => {
          const next: Action =
            kind === "uri"
              ? { kind, uri: address }
              : kind === "page"
                ? toPage(page)
                : kind === "custom"
                  ? before.action!
                  : { kind: kind as "none" | "reset" | "print" };
          change({ action: next });
        }}
      />
      {action.kind === "uri" && (
        <TextInput
          label="Web address"
          value={address}
          autoComplete="off"
          hasSpellCheck={false}
          onChange={(uri) => {
            setAddress(uri);
            change({ action: { kind: "uri", uri } });
          }}
          status={status(errors.action)}
        />
      )}
      {action.kind === "page" && (
        <TextInput
          label="Page number"
          value={page}
          autoComplete="off"
          onChange={(text) => {
            setPage(text);
            change({ action: toPage(text) });
          }}
          status={status(errors.action)}
        />
      )}
      {action.kind === "custom" && <Script label="Button script" script={action.script} />}
    </div>
  );
}
