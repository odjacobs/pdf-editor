import { ChevronDown, ChevronUp } from "lucide-react";
import { useEffect, useRef } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Selector } from "@astryxdesign/core/Selector";
import { byPage, CATEGORIES, categoryOf, countChanges, describe, MARK_COLORS, type CompareCategory } from "../../engine/compare-summary";
import type { CompareChange } from "../../engine/compare-types";
import { cssColor } from "../AnnotationLayer";
import "./compare.css";

export type CompareFilter = CompareCategory | "all";

export interface ComparePanelProps {
  otherName: string;
  openIs: "old" | "new";
  /** All the changes, before the filter. */
  changes: CompareChange[];
  /** Set when the comparison was stopped before the end. */
  partly: { compared: number; pairs: number } | null;
  /** The document has been edited since it was compared. */
  stale: boolean;
  filter: CompareFilter;
  onFilter: (filter: CompareFilter) => void;
  selected: number | null;
  onSelect: (change: CompareChange) => void;
  onSideBySide: () => void;
  onReport: () => void;
  onAgain: () => void;
  onClose: () => void;
}

export const shownBy = (changes: CompareChange[], filter: CompareFilter) => (filter === "all" ? changes : changes.filter((c) => categoryOf(c) === filter));

/** The differences found, by page, with a way to step through them. */
export function ComparePanel(props: ComparePanelProps) {
  const { changes, filter, selected, stale, partly } = props;
  const counts = countChanges(changes);
  const shown = shownBy(changes, filter);
  const at = shown.findIndex((c) => c.id === selected);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selected]);
  const step = (by: number) => {
    if (shown.length) props.onSelect(shown[at < 0 ? (by > 0 ? 0 : shown.length - 1) : (at + by + shown.length) % shown.length]);
  };
  const options = [
    { value: "all", label: `All differences (${changes.length})` },
    ...CATEGORIES.filter((c) => counts[c.id]).map((c) => ({ value: c.id, label: `${c.label} (${counts[c.id]})` })),
  ];

  return (
    <section className="compare-panel" aria-label="Comparison results">
      <p className="compare-note">
        The open document is the {props.openIs === "new" ? "newer" : "older"} version. The other file is {props.otherName}.
      </p>
      {stale && (
        <p className="compare-warning" role="alert">
          The document changed after the comparison.
        </p>
      )}
      {partly && (
        <p className="compare-warning">
          The comparison stopped before the end. {partly.pairs ? `It compared ${partly.compared} of ${partly.pairs} pages.` : "It compared no pages."}
        </p>
      )}
      <p className="compare-summary" role="status">
        {changes.length ? `${changes.length} ${changes.length === 1 ? "difference" : "differences"}` : "The program found no differences."}
      </p>
      {changes.length > 0 && (
        <div className="compare-controls">
          <Selector label="Show" options={options} value={filter} onChange={(value) => props.onFilter(value as CompareFilter)} />
          <Button isIconOnly variant="ghost" icon={<ChevronUp size={16} />} label="Previous difference" isDisabled={!shown.length || stale} onClick={() => step(-1)} />
          <Button isIconOnly variant="ghost" icon={<ChevronDown size={16} />} label="Next difference" isDisabled={!shown.length || stale} onClick={() => step(1)} />
        </div>
      )}
      <div className="compare-actions">
        <Button label="Side by side" isDisabled={!shown.length || stale} onClick={props.onSideBySide} />
        <Button label="Report" isDisabled={stale} onClick={props.onReport} />
        {stale && <Button variant="primary" label="Compare again" onClick={props.onAgain} />}
        <Button label="Close comparison" onClick={props.onClose} />
      </div>
      <div className="compare-list" ref={list}>
        {byPage(shown).map((group) => (
          <div key={group.place}>
            <h3>{group.place}</h3>
            <ul>
              {group.changes.map((change) => (
                <li key={change.id}>
                  <button type="button" aria-current={change.id === selected} disabled={stale} onClick={() => props.onSelect(change)}>
                    <span className="compare-dot" style={{ background: cssColor(MARK_COLORS[categoryOf(change)]) }} />
                    {describe(change)}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}
