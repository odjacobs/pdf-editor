import { useId, useState } from "react";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { RedactLook } from "../../engine/protect-types";
import type { Rgb } from "../../engine/types";
import { cssColor } from "../AnnotationLayer";
import { Frame, Swatches } from "../organize/fields";
import { sameColor } from "../organize/helpers";
import { FILL_CHOICES, hexToRgb, OVERLAY_COLORS, OVERLAY_PRESETS, overlayText, plural, rgbToHex } from "./protect";
import "./protect.css";

export interface RedactLookDialogProps {
  open: boolean;
  look: RedactLook;
  /** How many marks will be changed. */
  count: number;
  onApply: (look: RedactLook, asDefault: boolean) => void;
  onClose: () => void;
}

/** Choose the fill and words of redacted areas. */
export function RedactLookDialog(props: RedactLookDialogProps) {
  return props.open ? <Look {...props} /> : null;
}

const PREVIEW = { width: 260, height: 56, size: 14 };

function Look({ look: initial, count, onApply, onClose }: RedactLookDialogProps) {
  const [look, setLook] = useState<RedactLook>(initial);
  const [asDefault, setAsDefault] = useState(false);
  const change = (patch: Partial<RedactLook>) => setLook((l) => ({ ...l, ...patch }));
  const customId = useId();
  const isFill = (rgb: Rgb) => !!look.fill && sameColor(look.fill, rgb);
  const custom = !!look.fill && !FILL_CHOICES.some((c) => isFill(c.rgb));

  return (
    <Frame
      title="Look of redacted areas"
      width={560}
      action="Apply"
      valid
      onSubmit={() => onApply(look, asDefault)}
      onCancel={onClose}
    >
      {count > 0 && <p>Changes {plural(count, "mark")}.</p>}
      <fieldset className="organize-swatches protect-fill">
        <legend>Fill color</legend>
        {FILL_CHOICES.map((c) => (
          <button
            key={c.name}
            type="button"
            className={`swatch${isFill(c.rgb) ? " active" : ""}`}
            style={{ background: cssColor(c.rgb) }}
            aria-label={c.name}
            title={c.name}
            aria-pressed={isFill(c.rgb)}
            onClick={() => change({ fill: c.rgb })}
          />
        ))}
        <button
          type="button"
          className="swatch protect-none"
          aria-label="No fill"
          title="No fill"
          aria-pressed={!look.fill}
          onClick={() => change({ fill: null })}
        />
        <label htmlFor={customId}>{custom ? "Custom (chosen)" : "Custom"}</label>
        <input
          id={customId}
          type="color"
          value={rgbToHex(look.fill ?? [0, 0, 0])}
          onChange={(e) => change({ fill: hexToRgb(e.target.value) })}
        />
      </fieldset>

      <div className="organize-pair">
        <TextInput label="Words over the area" value={look.overlay} autoComplete="off" onChange={(overlay) => change({ overlay })} />
        <Selector
          label="Common words and FOIA codes"
          options={[
            { value: "none", label: "No words" },
            { value: "custom", label: "My own words" },
            ...OVERLAY_PRESETS.map((value) => ({ value, label: value })),
          ]}
          value={!look.overlay ? "none" : OVERLAY_PRESETS.includes(look.overlay) ? look.overlay : "custom"}
          onChange={(value) => value !== "custom" && change({ overlay: value === "none" ? "" : value })}
        />
      </div>
      <Swatches label="Color of the words" colors={OVERLAY_COLORS} value={look.overlayColor} onChange={(overlayColor) => change({ overlayColor })} />
      <CheckboxInput label="Repeat the words to fill the area" value={look.repeat} onChange={(repeat) => change({ repeat })} />

      <figure className="protect-preview">
        <div
          style={{
            width: PREVIEW.width,
            height: PREVIEW.height,
            fontSize: PREVIEW.size,
            background: cssColor(look.fill ?? [1, 1, 1]),
            color: cssColor(look.overlayColor),
          }}
        >
          {overlayText(look, PREVIEW.width, PREVIEW.height, PREVIEW.size)}
        </div>
        <figcaption>Preview</figcaption>
      </figure>
      <CheckboxInput label="Use for new marks too" value={asDefault} onChange={setAsDefault} />
    </Frame>
  );
}
