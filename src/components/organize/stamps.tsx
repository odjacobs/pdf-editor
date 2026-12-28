/** What the header, watermark and background dialogs share. */
import { useEffect, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Selector } from "@astryxdesign/core/Selector";
import { Slider } from "@astryxdesign/core/Slider";
import type { StampFont } from "../../engine/organize-types";

export const FONT_CSS: Record<StampFont, string> = {
  sans: "Helvetica, Arial, sans-serif",
  serif: '"Times New Roman", Times, serif',
  mono: '"Courier New", Courier, monospace',
};

export function FontSelect({ value, onChange }: { value: StampFont; onChange: (font: StampFont) => void }) {
  return (
    <Selector
      label="Font"
      options={[
        { value: "sans", label: "Sans" },
        { value: "serif", label: "Serif" },
        { value: "mono", label: "Mono" },
      ]}
      value={value}
      onChange={(font) => onChange(font as StampFont)}
    />
  );
}

/** How solid something is, held as 0 to 1 and shown as a percentage. */
export function OpacitySlider({ value, onChange }: { value: number; onChange: (opacity: number) => void }) {
  return (
    <Slider
      label="Opacity"
      min={1}
      max={100}
      step={1}
      value={Math.round(value * 100)}
      onChange={(percent: number) => onChange(percent / 100)}
      formatValue={(percent: number) => `${percent}%`}
      valueDisplay="text"
    />
  );
}

export interface Picture {
  name: string;
  bytes: Uint8Array;
}

/** The "choose a picture" button, with the name of what is chosen. */
export function PicturePicker({
  picture,
  onPick,
  onChange,
}: {
  picture: Picture | null;
  onPick: () => Promise<Picture | null>;
  onChange: (picture: Picture) => void;
}) {
  const [error, setError] = useState("");
  return (
    <div className="organize-picker">
      <Button
        label={picture ? "Select a different image…" : "Select image…"}
        onClick={() => {
          setError("");
          onPick()
            .then((chosen) => chosen && onChange(chosen))
            .catch((err) => setError(`The program cannot open the image: ${err instanceof Error ? err.message : String(err)}`));
        }}
      />
      <span>{picture ? picture.name : "No image is selected."}</span>
      {error && (
        <p className="organize-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** An address the browser can show a picture's bytes from. */
export function usePictureUrl(picture: Picture | null): string | null {
  const [url, setUrl] = useState<string | null>(null);
  const bytes = picture?.bytes;
  useEffect(() => {
    if (!bytes) return setUrl(null);
    // A copy, so that the Blob has an ordinary buffer of its own.
    const made = URL.createObjectURL(new Blob([new Uint8Array(bytes)]));
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [bytes]);
  return url;
}
