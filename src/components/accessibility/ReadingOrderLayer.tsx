import { useEffect, useState } from "react";
import type { EngineClient } from "../../engine/client";
import type { PageInfo, ReadingRegion, RegionType } from "../../engine/types";
import { boxStyle } from "../edit/ObjectLayer";
import "./accessibility.css";

export interface ReadingOrderLayerProps {
  engine: EngineClient;
  index: number;
  page: PageInfo;
  revision: number;
  selected: number | null;
  busy: boolean;
  onSelect: (id: number | null) => void;
  onMove: (id: number, by: -1 | 1) => void;
  onType: (id: number, type: RegionType) => void;
}

const TYPES: [RegionType, string][] = [
  ["H1", "Heading 1"],
  ["H2", "Heading 2"],
  ["H3", "Heading 3"],
  ["P", "Paragraph"],
  ["Figure", "Figure"],
  ["Table", "Table"],
  ["L", "List"],
  ["Artifact", "Artifact (not read aloud)"],
];

/** Over a page: what a screen reader goes through, numbered in order. A number chosen shows what can be done with its region. */
export function ReadingOrderLayer({ engine, index, page, revision, selected, busy, onSelect, onMove, onType }: ReadingOrderLayerProps) {
  const [regions, setRegions] = useState<ReadingRegion[]>([]);
  useEffect(() => {
    let stale = false;
    engine.call("readingOrder", index).then(
      (found) => !stale && setRegions(found),
      () => !stale && setRegions([]),
    );
    return () => {
      stale = true;
    };
  }, [engine, index, revision]);

  const at = regions.findIndex((r) => r.id === selected);
  const chosen = regions[at];
  return (
    <div className="a11y-layer" role="group" aria-label={`Reading order of page ${index + 1}`}>
      {regions.map((region, n) => (
        <div key={region.id} className={region.id === selected ? "a11y-region selected" : "a11y-region"} style={boxStyle(region.box, page)}>
          <button className="a11y-number" aria-label={`Region ${n + 1}: ${region.type}`} aria-pressed={region.id === selected} onClick={() => onSelect(region.id === selected ? null : region.id)}>
            {n + 1}
          </button>
        </div>
      ))}
      {chosen && (
        <div className="a11y-bar" role="toolbar" aria-label="Region" style={{ left: `${(Math.min(chosen.box[0], page.width * 0.4) / page.width) * 100}%`, top: `${(Math.min(chosen.box[3] + 6, page.height - 30) / page.height) * 100}%` }}>
          <button disabled={busy || at === 0} onClick={() => onMove(chosen.id, -1)}>
            Read earlier
          </button>
          <button disabled={busy || at === regions.length - 1} onClick={() => onMove(chosen.id, 1)}>
            Read later
          </button>
          <select aria-label="Region type" disabled={busy} value={TYPES.some(([t]) => t === chosen.standardType) ? chosen.standardType : ""} onChange={(e) => onType(chosen.id, e.target.value as RegionType)}>
            <option value="" disabled>
              {chosen.type}
            </option>
            {TYPES.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
      )}
    </div>
  );
}
