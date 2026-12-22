import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import { resolveRanges, type PageChoice } from "./helpers";
import "./organize.css";

export { formatRanges, parseRanges } from "./helpers";
export type { PageChoice } from "./helpers";

interface Props {
  value: PageChoice;
  onChange: (value: PageChoice) => void;
  pageCount: number;
  /** Zero-based page being looked at. */
  current: number;
  /** Allow only one run of pages. */
  single?: boolean;
}

/** Choose all pages, the current one or a typed range, and all, odd or even of them. */
export function PageRangeField({ value, onChange, pageCount, current, single }: Props) {
  const resolved = resolveRanges(value, pageCount, current, single);
  const error = "error" in resolved ? resolved.error : null;
  return (
    <div className="organize-range">
      <RadioList
        label="Pages"
        value={value.which}
        onChange={(which) => onChange({ ...value, which: which as PageChoice["which"] })}
      >
        <RadioListItem label={`All ${pageCount} ${pageCount === 1 ? "page" : "pages"}`} value="all" />
        <RadioListItem label={`Current page (${current + 1})`} value="current" />
        <RadioListItem label="Range" value="range" />
      </RadioList>
      {value.which === "range" && (
        <TextInput
          label="Page range"
          description={single ? "For example 3-10" : "For example 1-5, 8, 11-13"}
          value={value.text}
          onChange={(text) => onChange({ ...value, text })}
          status={error ? { type: "error", message: error } : undefined}
        />
      )}
      {value.which !== "current" && (
        <Selector
          label="Odd or even pages"
          options={[
            { value: "all", label: "Odd and even pages" },
            { value: "odd", label: "Odd pages only" },
            { value: "even", label: "Even pages only" },
          ]}
          value={value.subset}
          onChange={(subset) => onChange({ ...value, subset: subset as PageChoice["subset"] })}
        />
      )}
      {value.which === "all" && error && (
        <p className="organize-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
