/**
 * The bar shown while page text is being edited. Its controls leave the focus,
 * and so the caret, in the text: the bar cancels mousedown everywhere but on
 * its two inputs. Those two take the focus and the caller has to restore the
 * selection afterwards:
 * - the size box, when clicked or tabbed into (its arrow button and list do not);
 * - the custom colour input, whose picker is the system's.
 * Tabbing to any button moves the focus too.
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Bold, ChevronDown, Italic } from "lucide-react";
import type { TextFormat } from "../../engine/edit-types";
import type { Rgb, TextStyle } from "../../engine/types";
import { cssColor } from "../AnnotationLayer";
import { INK_COLORS, parseNumber, sameColor } from "../organize/helpers";
import "./format.css";
import { shortcut } from "../../platform/keys";

const FAMILIES: { value: TextStyle["family"]; label: string }[] = [
  { value: "sans", label: "Sans" },
  { value: "serif", label: "Serif" },
  { value: "mono", label: "Mono" },
];
const SIZES = [6, 8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 32, 36, 48, 60, 72];
const MIN_SIZE = 1;
const MAX_SIZE = 400;

const hex = (rgb: Rgb) => `#${rgb.map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("")}`;
const fromHex = (text: string): Rgb => [1, 3, 5].map((i) => parseInt(text.slice(i, i + 2), 16) / 255) as Rgb;

export interface FormatBarProps {
  /** The style at the caret or of the selection. */
  value: TextStyle;
  /** True where the selection has more than one value. */
  mixed?: Partial<Record<keyof TextStyle, boolean>>;
  /** Only the property that was changed is given. */
  onChange: (format: TextFormat) => void;
  disabled?: boolean;
}

export function FormatBar({ value, mixed, onChange, disabled }: FormatBarProps) {
  return (
    <div
      className="format-bar"
      role="group"
      aria-label="Text format"
      onMouseDown={(e) => {
        if (!(e.target instanceof HTMLInputElement)) e.preventDefault();
      }}
    >
      <div className="format-group" role="group" aria-label="Font family" title="Select the Sans, Serif, or Mono font">
        {FAMILIES.map((f) => (
          <button
            key={f.value}
            type="button"
            className={`format-button format-${f.value}`}
            aria-pressed={!mixed?.family && value.family === f.value}
            disabled={disabled}
            onClick={() => onChange({ family: f.value })}
          >
            {f.label}
          </button>
        ))}
      </div>
      <SizeBox size={mixed?.size ? null : value.size} disabled={disabled} onSize={(size) => onChange({ size })} />
      <div className="format-group">
        {(
          [
            ["bold", "Bold", "Ctrl+B", Bold],
            ["italic", "Italic", "Ctrl+I", Italic],
          ] as const
        ).map(([key, label, keys, Icon]) => (
          <button
            key={key}
            type="button"
            className="format-button"
            aria-label={label}
            title={`${label} (${shortcut(keys)})`}
            aria-pressed={mixed?.[key] ? "mixed" : value[key]}
            disabled={disabled}
            // A mixed selection is made all bold or italic first.
            onClick={() => onChange({ [key]: mixed?.[key] ? true : !value[key] })}
          >
            <Icon size={16} />
          </button>
        ))}
      </div>
      <div className="format-group format-colors" role="group" aria-label="Text color">
        {INK_COLORS.map((c) => {
          const active = !mixed?.color && sameColor(c.rgb, value.color);
          return (
            <button
              key={c.name}
              type="button"
              className={active ? "swatch active" : "swatch"}
              style={{ background: cssColor(c.rgb) }}
              title={c.name}
              aria-label={`${c.name} color`}
              aria-pressed={active}
              disabled={disabled}
              onClick={() => onChange({ color: c.rgb })}
            />
          );
        })}
        <CustomColor color={mixed?.color ? null : value.color} disabled={disabled} onColor={(color) => onChange({ color })} />
      </div>
    </div>
  );
}

/** The system's colour picker. The change is reported once the picker settles, not at every step in it. */
function CustomColor({ color, disabled, onColor }: { color: Rgb | null; disabled?: boolean; onColor: (rgb: Rgb) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const report = useRef(onColor);
  report.current = onColor;
  const shown = color ? hex(color) : "#000000";

  useEffect(() => {
    if (input.current) input.current.value = shown;
  }, [shown]);

  useEffect(() => {
    const element = input.current;
    if (!element) return;
    // React's onChange is the "input" event; the native "change" is the final one.
    const change = () => report.current(fromHex(element.value));
    element.addEventListener("change", change);
    return () => element.removeEventListener("change", change);
  }, []);

  return (
    <input
      ref={input}
      type="color"
      className={color ? "format-custom" : "format-custom format-mixed"}
      defaultValue={shown}
      title={color ? "Custom color" : "Custom color. The selection has more than one color."}
      aria-label="Custom color"
      disabled={disabled}
    />
  );
}

/** A box that takes a typed size, with a list of common ones. */
function SizeBox({ size, disabled, onSize }: { size: number | null; disabled?: boolean; onSize: (size: number) => void }) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const [draft, setDraftState] = useState<string | null>(null);
  // Read by the handlers, so that a blur during onSize does not apply the same text twice.
  const typed = useRef<string | null>(null);
  const setDraft = (text: string | null) => {
    typed.current = text;
    setDraftState(text);
  };
  const [open, setOpen] = useState(false);
  /** The size in the list the arrow keys are on. */
  const [at, setAt] = useState(-1);
  const shown = open && !disabled;

  const current = size === null ? "" : String(+size.toFixed(2));
  const number = draft === null ? NaN : parseNumber(draft);
  const invalid = draft !== null && draft.trim() !== "" && !(number >= MIN_SIZE && number <= MAX_SIZE);

  const close = () => {
    setOpen(false);
    setAt(-1);
  };
  const openList = () => {
    setOpen(true);
    setAt(size === null ? -1 : SIZES.indexOf(size));
  };
  /** Use what was typed, if it is a size and a different one. */
  const commit = () => {
    const text = typed.current;
    if (text === null) return;
    setDraft(null);
    const n = parseNumber(text);
    if (n >= MIN_SIZE && n <= MAX_SIZE && n !== size) onSize(n);
  };
  const choose = (n: number) => {
    setDraft(null);
    close();
    onSize(n);
  };

  // The list may be open without the box having the focus, so a press elsewhere closes it.
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) close();
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [open]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!shown) openList();
      else setAt((i) => Math.min(SIZES.length - 1, Math.max(0, i + (e.key === "ArrowDown" ? 1 : -1))));
      setDraft(null);
    } else if (e.key === "Enter") {
      if (shown && at >= 0 && typed.current === null) choose(SIZES[at]);
      else {
        close();
        commit();
      }
    } else if (e.key === "Escape") {
      // With nothing to undo here, Escape is the caller's.
      if (!shown && typed.current === null) return;
      if (shown) close();
      else setDraft(null);
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <div className="format-size" ref={root}>
      <input
        role="combobox"
        aria-label="Font size in points"
        title="Font size in points, 1 to 400"
        aria-expanded={shown}
        aria-controls={`${id}-list`}
        aria-activedescendant={shown && at >= 0 ? `${id}-${SIZES[at]}` : undefined}
        aria-invalid={invalid || undefined}
        inputMode="decimal"
        autoComplete="off"
        value={draft ?? current}
        disabled={disabled}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => {
          setDraft(e.target.value);
          setAt(-1);
        }}
        onKeyDown={onKeyDown}
        onBlur={() => {
          close();
          commit();
        }}
      />
      <button
        type="button"
        className="format-size-open"
        aria-label="Common sizes"
        tabIndex={-1}
        disabled={disabled}
        onClick={() => (shown ? close() : openList())}
      >
        <ChevronDown size={14} />
      </button>
      {shown && (
        <ul className="format-sizes" role="listbox" id={`${id}-list`} aria-label="Font sizes">
          {SIZES.map((n, i) => (
            <li
              key={n}
              id={`${id}-${n}`}
              ref={i === at ? (el) => el?.scrollIntoView({ block: "nearest" }) : undefined}
              className={i === at ? "format-at" : undefined}
              role="option"
              aria-selected={n === size}
              onClick={() => choose(n)}
            >
              {n}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
