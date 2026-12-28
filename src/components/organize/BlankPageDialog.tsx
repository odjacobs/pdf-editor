import { useState } from "react";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { PageSize } from "../../engine/organize-types";
import type { PageInfo } from "../../engine/types";
import { Frame } from "./fields";
import {
  describeSize,
  orientationOf,
  parseWhole,
  STANDARD_SIZES,
  standardSize,
  type Orientation,
  type SizeName,
} from "./helpers";

export interface BlankPageResult {
  /** The gap the pages go into: 0 is before the first page. */
  at: number;
  count: number;
  size: PageSize;
}

export interface BlankPageDialogProps {
  pages: PageInfo[];
  /** Zero-based page being looked at. */
  current: number;
  onDone: (result: BlankPageResult | null) => void;
}

/** Ask where to put empty pages, how many and how large. */
export function BlankPageDialog({ pages, current, onDone }: BlankPageDialogProps) {
  const [place, setPlace] = useState<"before" | "after">("after");
  const [page, setPage] = useState(String(current + 1));
  const [count, setCount] = useState("1");
  const [name, setName] = useState<SizeName | "same">("same");
  const [orientation, setOrientation] = useState<Orientation>(orientationOf(pages[current]));

  const number = parseWhole(page, 1, pages.length);
  const howMany = parseWhole(count, 1, 999);
  const now = pages[current];
  const size = name === "same" ? { width: now.width, height: now.height } : standardSize(name, orientation);

  return (
    <Frame
      title="Insert blank pages"
      width={440}
      action="Insert"
      valid={!!number && !!howMany}
      onSubmit={() => onDone({ at: place === "before" ? number - 1 : number, count: howMany, size })}
      onCancel={() => onDone(null)}
    >
      <div className="organize-pair">
        <Selector
          label="Position"
          options={[
            { value: "before", label: "Before page" },
            { value: "after", label: "After page" },
          ]}
          value={place}
          onChange={(value) => setPlace(value as "before" | "after")}
        />
        <TextInput
          label={`Page (1 to ${pages.length})`}
          value={page}
          onChange={setPage}
          status={number ? undefined : { type: "error", message: `Type a number from 1 to ${pages.length}.` }}
        />
      </div>
      <TextInput
        label="Number of blank pages"
        value={count}
        onChange={setCount}
        status={howMany ? undefined : { type: "error", message: "Type a number from 1 to 999." }}
      />
      <div className="organize-pair">
        <Selector
          label="Size"
          options={[
            { value: "same", label: "Same as the current page" },
            ...(Object.keys(STANDARD_SIZES) as SizeName[]).map((value) => ({ value, label: value })),
          ]}
          value={name}
          onChange={(value) => setName(value as SizeName | "same")}
        />
        {name !== "same" && (
          <Selector
            label="Orientation"
            options={[
              { value: "portrait", label: "Portrait" },
              { value: "landscape", label: "Landscape" },
            ]}
            value={orientation}
            onChange={(value) => setOrientation(value as Orientation)}
          />
        )}
      </div>
      <p>{describeSize(size, "in")}</p>
    </Frame>
  );
}
