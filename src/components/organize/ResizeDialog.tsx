import { useState } from "react";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { Selector } from "@astryxdesign/core/Selector";
import type { PageRange, PageSize } from "../../engine/organize-types";
import type { PageInfo } from "../../engine/types";
import { Frame, LengthField, UnitSelect } from "./fields";
import {
  choiceFromRange,
  describeSize,
  MAX_SIDE,
  MIN_SIDE,
  orientationOf,
  resolveRanges,
  sizeName,
  STANDARD_SIZES,
  standardSize,
  type Orientation,
  type SizeName,
  type Unit,
} from "./helpers";
import { PageRangeField } from "./PageRangeField";

export interface ResizeResult {
  size: PageSize;
  scaleContent: boolean;
  ranges: PageRange[];
}

export interface ResizeDialogProps {
  pages: PageInfo[];
  /** Zero-based page being looked at. */
  current: number;
  onDone: (result: ResizeResult | null) => void;
}

/** Ask what size pages should become. */
export function ResizeDialog({ pages, current, onDone }: ResizeDialogProps) {
  const now = pages[current];
  const [name, setName] = useState<SizeName | "custom">(sizeName(now) ?? "Letter");
  const [orientation, setOrientation] = useState<Orientation>(orientationOf(now));
  const [custom, setCustom] = useState<PageSize>({ width: now.width, height: now.height });
  const [unit, setUnit] = useState<Unit>("in");
  const [scaleContent, setScaleContent] = useState(true);
  const [choice, setChoice] = useState(() => choiceFromRange(null, pages.length));

  const size = name === "custom" ? custom : standardSize(name, orientation);
  const resolved = resolveRanges(choice, pages.length, current);
  const ranges = "error" in resolved ? null : resolved;
  const sideError = (value: number) =>
    value >= MIN_SIDE && value <= MAX_SIDE
      ? undefined
      : `Type a length from ${describeSize({ width: MIN_SIDE, height: MAX_SIDE }, unit).replace(" × ", " to ")}.`;
  const valid = !!ranges && !sideError(size.width) && !sideError(size.height);

  return (
    <Frame
      title="Change page size"
      width={440}
      action="Resize"
      valid={valid}
      onSubmit={() => onDone({ size, scaleContent, ranges: ranges! })}
      onCancel={() => onDone(null)}
    >
      <p>
        The size of page {current + 1} is {describeSize(now, unit)}.
      </p>
      <div className="organize-pair">
        <Selector
          label="Size"
          options={[
            ...(Object.keys(STANDARD_SIZES) as SizeName[]).map((value) => ({ value, label: value })),
            { value: "custom", label: "Custom" },
          ]}
          value={name}
          onChange={(value) => {
            // A custom size starts from the one that was chosen.
            if (value === "custom") setCustom(size);
            setName(value as SizeName | "custom");
          }}
        />
        <UnitSelect value={unit} onChange={setUnit} />
      </div>
      {name === "custom" ? (
        <div className="organize-pair">
          <LengthField
            label="Width"
            unit={unit}
            points={custom.width}
            error={sideError(custom.width)}
            onChange={(width) => setCustom((s) => ({ ...s, width }))}
          />
          <LengthField
            label="Height"
            unit={unit}
            points={custom.height}
            error={sideError(custom.height)}
            onChange={(height) => setCustom((s) => ({ ...s, height }))}
          />
        </div>
      ) : (
        <>
          <RadioList
            label="Orientation"
            orientation="horizontal"
            value={orientation}
            onChange={(value) => setOrientation(value as Orientation)}
          >
            <RadioListItem label="Portrait" value="portrait" />
            <RadioListItem label="Landscape" value="landscape" />
          </RadioList>
          <p>{describeSize(size, unit)}</p>
        </>
      )}
      <CheckboxInput label="Scale the content to fit" value={scaleContent} onChange={setScaleContent} />
      <PageRangeField value={choice} onChange={setChoice} pageCount={pages.length} current={current} />
    </Frame>
  );
}
