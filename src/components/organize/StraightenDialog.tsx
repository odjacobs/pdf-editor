import { useEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { reason } from "../../app/reason";
import type { EngineClient } from "../../engine/client";
import { formatTilt, tiltFor, tiltStatus, toStraighten, type PageTilt, type Tilt, type TiltEntry, type TiltStatus } from "../../engine/deskew";
import type { PageInfo } from "../../engine/types";
import { choiceFromRange, inRange, resolveRanges } from "./helpers";
import { fitScale, PagePicture } from "./PagePicture";
import { PageRangeField } from "./PageRangeField";
import "./organize.css";

/** The pages to straighten, and what the notice says about the other pages. */
export interface StraightenResult {
  tilts: PageTilt[];
  /** Pages with too small a tilt to see. */
  straight: number;
  /** Pages with no angle: none was found, or the user removed it. */
  unclear: number;
}

export interface StraightenDialogProps {
  engine: EngineClient;
  pages: PageInfo[];
  /** Zero-based page being looked at. */
  current: number;
  /** Measure the tilt of each of these pages. */
  measure: (pages: number[], progress: (done: number) => void, signal: AbortSignal) => Promise<(Tilt | null)[]>;
  onDone: (result: StraightenResult | null) => void;
}

const TITLE = "Straighten pages";

type Stage = { kind: "select" } | { kind: "measure"; done: number; total: number } | { kind: "review" };

const count = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

const STATUS: Record<TiltStatus, string> = {
  straighten: "",
  straight: "Already straight",
  unclear: "No clear angle",
  none: "No angle",
  incorrect: "Incorrect angle",
};

/** Remove the tilt of scanned pages: measure each page, let the user see and change the angles, then report them. */
export function StraightenDialog({ engine, pages, current, measure, onDone }: StraightenDialogProps) {
  const [stage, setStage] = useState<Stage>({ kind: "select" });
  const [choice, setChoice] = useState(() => choiceFromRange(null, pages.length));
  const [entries, setEntries] = useState<TiltEntry[]>([]);
  const [looking, setLooking] = useState(current);
  const [failure, setFailure] = useState<string | null>(null);
  const measuring = useRef<AbortController | null>(null);
  useEffect(() => () => measuring.current?.abort(), []);

  const ranges = resolveRanges(choice, pages.length, current);
  const chosen = "error" in ranges ? [] : pages.map((_, i) => i).filter((i) => ranges.some((r) => inRange(r, i)));

  const start = async () => {
    const abort = (measuring.current = new AbortController());
    setFailure(null);
    setStage({ kind: "measure", done: 0, total: chosen.length });
    try {
      const tilts = await measure(chosen, (done) => !abort.signal.aborted && setStage({ kind: "measure", done, total: chosen.length }), abort.signal);
      if (abort.signal.aborted) return;
      const next = chosen.map((page, i): TiltEntry => ({ page, found: tilts[i], typed: null }));
      setEntries(next);
      // The first page that will change, to show what the change is.
      setLooking((next.find((e) => tiltStatus(e) === "straighten") ?? next[0]).page);
      setStage({ kind: "review" });
    } catch (err) {
      if (abort.signal.aborted) return;
      setFailure(reason(err));
      setStage({ kind: "select" });
    }
  };
  const stop = () => {
    measuring.current?.abort();
    setStage({ kind: "select" });
  };

  const submit = () => {
    const status = entries.map(tiltStatus);
    onDone({
      tilts: toStraighten(entries),
      straight: status.filter((s) => s === "straight").length,
      unclear: status.filter((s) => s === "unclear" || s === "none").length,
    });
  };

  const width = stage.kind === "review" ? 760 : 480;
  return (
    <Dialog isOpen purpose="form" width={width} maxHeight="90vh" onOpenChange={(open) => !open && (stage.kind === "measure" ? stop() : onDone(null))}>
      <div className="modal-body organize-body">
        <DialogHeader title={TITLE} />
        {stage.kind === "select" && (
          <>
            <p>The program measures the tilt of each scanned page. You can change the angles before the program straightens the pages.</p>
            <PageRangeField value={choice} onChange={setChoice} pageCount={pages.length} current={current} />
            {failure && (
              <p className="organize-error" role="alert">
                {failure}
              </p>
            )}
            <div className="modal-buttons">
              <Button variant="primary" label="Measure the tilt" isDisabled={!chosen.length} onClick={() => void start()} />
              <Button label="Cancel" onClick={() => onDone(null)} />
            </div>
          </>
        )}
        {stage.kind === "measure" && (
          <>
            <ProgressBar label={`Page ${Math.min(stage.done + 1, stage.total)} of ${stage.total}`} value={stage.done} max={stage.total} hasValueLabel />
            <div className="modal-buttons">
              <Button label="Cancel" onClick={stop} />
            </div>
          </>
        )}
        {stage.kind === "review" && (
          <Review
            engine={engine}
            pages={pages}
            entries={entries}
            looking={looking}
            onLook={setLooking}
            onChange={(page, typed) => setEntries((list) => list.map((e) => (e.page === page ? { ...e, typed } : e)))}
            onSubmit={submit}
            onBack={() => setStage({ kind: "select" })}
            onCancel={() => onDone(null)}
          />
        )}
      </div>
    </Dialog>
  );
}

interface ReviewProps {
  engine: EngineClient;
  pages: PageInfo[];
  entries: TiltEntry[];
  /** The page in the preview. */
  looking: number;
  onLook: (page: number) => void;
  onChange: (page: number, typed: string) => void;
  onSubmit: () => void;
  onBack: () => void;
  onCancel: () => void;
}

/** The list of pages with their angles, and one page as it will be. */
function Review({ engine, pages, entries, looking, onLook, onChange, onSubmit, onBack, onCancel }: ReviewProps) {
  const status = entries.map(tiltStatus);
  const of = (wanted: TiltStatus[]) => status.filter((s) => wanted.includes(s)).length;
  const [turn, straight, unclear, incorrect] = [of(["straighten"]), of(["straight"]), of(["unclear", "none"]), of(["incorrect"])];
  const summary = [
    `${count(entries.length, "page", "pages")}.`,
    turn ? `The program will straighten ${count(turn, "page", "pages")}.` : "No page has a tilt.",
    straight ? `${count(straight, "page is", "pages are")} already straight.` : "",
    unclear ? `${count(unclear, "page has", "pages have")} no clear angle.` : "",
    incorrect ? `${count(incorrect, "angle is", "angles are")} incorrect.` : "",
  ];
  const shown = entries.find((e) => e.page === looking) ?? entries[0];
  const tilt = tiltFor(shown);
  const size = pages[shown.page];
  const scale = fitScale(size, 300, 400);
  const ready = turn > 0 && !incorrect;
  return (
    <form
      className="collate-form"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) onSubmit();
      }}
    >
      <p role="status" className="collate-question">
        {summary.filter(Boolean).join(" ")}
      </p>
      <div className="organize-split">
        <div className="organize-fields">
          <div className="collate-list straighten-list">
            <table className="organize-table collate-table">
              <thead>
                <tr>
                  <th>Page</th>
                  <th>Tilt in degrees</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((entry, i) => (
                  <tr key={entry.page} className={entry.page === shown.page ? "straighten-shown" : undefined} onClick={() => onLook(entry.page)}>
                    <td>{entry.page + 1}</td>
                    <td>
                      <input
                        className="collate-number"
                        aria-label={`Tilt of page ${entry.page + 1} in degrees`}
                        aria-invalid={status[i] === "incorrect"}
                        autoComplete="off"
                        inputMode="decimal"
                        value={entry.typed ?? (entry.found ? formatTilt(entry.found.degrees) : "")}
                        onFocus={() => onLook(entry.page)}
                        onChange={(e) => onChange(entry.page, e.target.value)}
                      />
                    </td>
                    <td>{STATUS[status[i]]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="collate-question">A positive angle is a clockwise tilt. If you clear the angle of a page, the page does not change.</p>
        </div>
        <figure className="organize-stage">
          <div className="organize-page straighten-sheet" style={{ width: size.width * scale, height: size.height * scale }}>
            <div className="straighten-turn" style={{ transform: `rotate(${typeof tilt === "number" ? -tilt : 0}deg)` }}>
              <PagePicture engine={engine} index={shown.page} page={size} scale={scale} />
            </div>
          </div>
          <figcaption>
            {typeof tilt === "number" && Math.abs(tilt) > 0 ? `Preview of page ${shown.page + 1} after the change` : `Page ${shown.page + 1} with no change`}
          </figcaption>
        </figure>
      </div>
      <div className="modal-buttons">
        <span className="push-right">
          <Button label="Change the pages" onClick={onBack} />
        </span>
        <Button type="submit" variant="primary" label="Straighten pages" isDisabled={!ready} />
        <Button label="Cancel" onClick={onCancel} />
      </div>
    </form>
  );
}
