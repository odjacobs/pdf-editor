import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { NOT_CHECKED, pagesInWords, totals, type OfferedFix } from "../../engine/preflight-profiles";
import type { PreflightGroup, PreflightPlace, PreflightResult, Severity } from "../../engine/preflight-types";
import type { Standard } from "../../engine/types";
import "./preflight.css";

export interface ResultsPanelProps {
  result: PreflightResult | null;
  /** The document has changed since it was analyzed. */
  stale: boolean;
  busy: boolean;
  fixes: OfferedFix[];
  /** What the last fix-ups did. */
  done: string[];
  onAnalyze: () => void;
  onChoose: () => void;
  onFix: (fix: OfferedFix) => void;
  onPlace: (place: PreflightPlace) => void;
  onSave: (format: "pdf" | "text") => void;
  onConvert: (standard: Standard) => void;
}

const SEVERITIES: [Severity, string][] = [
  ["error", "Errors"],
  ["warning", "Warnings"],
  ["info", "Information"],
];

function Group({ group, onPlace }: { group: PreflightGroup; onPlace: (place: PreflightPlace) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        {group.title} <span className="preflight-count">{group.count}</span>
      </summary>
      {open && (
        <ul>
          {group.pages.length > 1 && <li className="preflight-note">{pagesInWords(group.pages)}</li>}
          {group.places.map((place, i) => (
            <li key={i}>
              {place.page < 0 ? (
                <span>Document: {place.detail}</span>
              ) : (
                <button type="button" onClick={() => onPlace(place)}>
                  Page {place.page + 1}: {place.detail}
                </button>
              )}
            </li>
          ))}
          {group.places.length > 0 && group.count > group.places.length && <li className="preflight-note">and {group.count - group.places.length} more</li>}
        </ul>
      )}
    </details>
  );
}

/** What preflight found, as a tree (severity, check, place), with the fix-ups that answer it. */
export function ResultsPanel(props: ResultsPanelProps) {
  const { result, stale, busy, fixes } = props;
  if (!result) {
    return (
      <div className="panel-scroll preflight-panel">
        <p className="preflight-note">There are no results for this document.</p>
        <Button label="Select a profile…" onClick={props.onChoose} />
      </div>
    );
  }
  const sum = totals(result);
  const inv = result.inventory;
  return (
    <div className="panel-scroll preflight-panel" aria-label="Preflight results">
      <h3>{result.profile}</h3>
      <p role="status">
        {result.groups.length ? `${sum.error} errors, ${sum.warning} warnings, ${sum.info} for information.` : "The program found no problems."}
        {result.analyzed < result.pageCount ? ` The analysis stopped after ${result.analyzed} of ${result.pageCount} pages.` : ""}
      </p>
      {stale && (
        <p className="preflight-stale" role="alert">
          The document changed after this analysis.
        </p>
      )}
      <div className="preflight-buttons">
        <Button size="sm" label="Analyze again" isDisabled={busy} onClick={props.onAnalyze} />
        <Button size="sm" label="Profiles…" onClick={props.onChoose} />
        <Button size="sm" label="Save report as PDF" onClick={() => props.onSave("pdf")} />
        <Button size="sm" label="Save report as text" onClick={() => props.onSave("text")} />
      </div>
      {SEVERITIES.map(([severity, title]) => {
        const groups = result.groups.filter((g) => g.severity === severity);
        if (!groups.length) return null;
        return (
          <section key={severity} className={`preflight-severity ${severity}`} aria-label={title}>
            <h4>
              {title} <span className="preflight-count">{sum[severity]}</span>
            </h4>
            {groups.map((g) => (
              <Group key={g.key} group={g} onPlace={props.onPlace} />
            ))}
          </section>
        );
      })}

      {(fixes.length > 0 || result.standard) && (
        <section aria-label="Corrections">
          <h4>Corrections</h4>
          {fixes.map((offered) => (
            <div key={offered.label} className="preflight-fix">
              <Button size="sm" label={offered.label} isDisabled={busy || stale} onClick={() => props.onFix(offered)} />
              <p className="preflight-note">{offered.note}</p>
            </div>
          ))}
          {result.standard && (
            <div className="preflight-fix">
              <Button size="sm" label={`Save a ${result.standard} copy…`} isDisabled={busy || stale} onClick={() => props.onConvert(result.standard!)} />
              <p className="preflight-note">This saves a copy and does not change this document. The program creates the copy only if it can correct all problems without data loss. For other options, use File &gt; PDF/A and PDF/X.</p>
            </div>
          )}
        </section>
      )}
      {props.done.length > 0 && (
        <ul className="preflight-done" role="status" aria-label="Correction results">
          {props.done.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      )}

      <details>
        <summary>Document contents</summary>
        <h4>Fonts</h4>
        <ul>
          {inv.fonts.map((f) => (
            <li key={f.id}>
              {f.name}: {f.type}, {f.embedded ? (f.subset ? "embedded (subset)" : "embedded (full)") : "not embedded"}
            </li>
          ))}
          {!inv.fonts.length && <li>None</li>}
        </ul>
        <h4>Images</h4>
        <ul>
          {inv.pictures.slice(0, 100).map((p) => (
            <li key={p.id}>
              Page {p.page + 1}: {p.width} x {p.height}, {p.ppi} ppi, {p.color}
            </li>
          ))}
          {inv.pictures.length > 100 && <li>and {inv.pictures.length - 100} more</li>}
          {!inv.pictures.length && <li>None</li>}
        </ul>
        <h4>Color spaces</h4>
        <p>{inv.colorSpaces.join(", ") || "None"}</p>
        <p>Spot colors: {inv.spots.join(", ") || "none"}</p>
        <h4>Page boxes</h4>
        <ul>
          {inv.boxes.slice(0, 30).map((b, i) => (
            <li key={i}>
              {pagesInWords(b.pages)}: media {b.media.map(Math.round).join(" ")}; trim {b.trim?.map(Math.round).join(" ") ?? "none"}; bleed {b.bleed?.map(Math.round).join(" ") ?? "none"}
            </li>
          ))}
        </ul>
      </details>
      <p className="preflight-note">{NOT_CHECKED}</p>
    </div>
  );
}
