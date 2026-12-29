import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { TextInput } from "@astryxdesign/core/TextInput";
import { reason } from "../../app/reason";
import type { EngineClient } from "../../engine/client";
import {
  areaAt,
  canOrder,
  collateOrder,
  duplicates,
  formatRuns,
  missingRuns,
  needingAnswer,
  numberFor,
  pageNumberIn,
  readEntry,
  type CollateEntry,
  type PageArea,
  type PageNumber,
  type Unnumbered,
} from "../../engine/collate";
import type { PageInfo } from "../../engine/types";
import { AreaImage } from "./AreaImage";
import { choiceFromRange, inRange, resolveRanges } from "./helpers";
import { fitScale, PagePicture } from "./PagePicture";
import { PageRangeField } from "./PageRangeField";
import "./organize.css";

/** The new order, and what the notice says about how it came about. */
export interface CollateResult {
  order: number[];
  /** Pages that took part. */
  pages: number;
  /** Pages whose number the user gave or accepted. */
  answered: number;
  /** Pages the user said have no number. */
  unnumbered: number;
}

export interface CollateDialogProps {
  engine: EngineClient;
  pages: PageInfo[];
  /** Zero-based page being looked at. */
  current: number;
  /** Read the number in the area of each of these pages. */
  read: (pages: number[], area: PageArea, mirror: boolean, progress: (done: number) => void, signal: AbortSignal) => Promise<(PageNumber | null)[]>;
  onDone: (result: CollateResult | null) => void;
}

const TITLE = "Collate pages";
/** Where page numbers usually are: the middle of the bottom edge. */
const START: PageArea = [0.3, 0.9, 0.7, 1];

type Stage =
  | { kind: "mark" }
  | { kind: "read"; done: number; total: number }
  /** `queue` is the pages that needed an answer when this stage began; `at` is the one on show. */
  | { kind: "identify"; queue: number[]; at: number }
  | { kind: "review" };

const count = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const listOf = (items: string[]) => (items.length < 3 ? items.join(" and ") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

/** Put pages in the order of the numbers printed on them, such as a stack that was scanned out of order. */
export function CollateDialog({ engine, pages, current, read, onDone }: CollateDialogProps) {
  const [stage, setStage] = useState<Stage>({ kind: "mark" });
  const [area, setArea] = useState<PageArea>(START);
  const [mirror, setMirror] = useState(false);
  const [choice, setChoice] = useState(() => choiceFromRange(null, pages.length));
  const [looking, setLooking] = useState(current);
  const [entries, setEntries] = useState<CollateEntry[]>([]);
  const [placement, setPlacement] = useState<Unnumbered>("follow");
  const [failure, setFailure] = useState<string | null>(null);
  const [inOrder, setInOrder] = useState(false);
  /** How much larger than its box a page shows. All pages of the window use the same value. */
  const [zoom, setZoom] = useState(1);
  const reading = useRef<AbortController | null>(null);
  useEffect(() => () => reading.current?.abort(), []);

  const ranges = resolveRanges(choice, pages.length, current);
  const chosen = "error" in ranges ? [] : pages.map((_, i) => i).filter((i) => ranges.some((r) => inRange(r, i)));

  const change = (page: number, patch: Partial<CollateEntry>) => {
    setInOrder(false);
    setEntries((list) => list.map((e) => (e.page === page ? { ...e, ...patch } : e)));
  };

  const start = async () => {
    const abort = (reading.current = new AbortController());
    setFailure(null);
    setInOrder(false);
    setStage({ kind: "read", done: 0, total: chosen.length });
    try {
      const numbers = await read(chosen, area, mirror, (done) => !abort.signal.aborted && setStage({ kind: "read", done, total: chosen.length }), abort.signal);
      if (abort.signal.aborted) return;
      const next = chosen.map((page, i) => readEntry(page, numbers[i]));
      const open = needingAnswer(next);
      setEntries(next);
      setStage(open.length ? { kind: "identify", queue: open, at: 0 } : { kind: "review" });
    } catch (err) {
      if (abort.signal.aborted) return;
      setFailure(reason(err));
      setStage({ kind: "mark" });
    }
  };
  const stop = () => {
    reading.current?.abort();
    setStage({ kind: "mark" });
  };

  const identify = (page?: number) => {
    const queue = needingAnswer(entries);
    if (queue.length)
      setStage({
        kind: "identify",
        queue,
        at: Math.max(0, page === undefined ? 0 : queue.indexOf(page)),
      });
  };

  const submit = () => {
    const keys = entries.map((e) => ({ page: e.page, key: numberFor(e) }));
    const order = collateOrder(keys, placement, pages.length);
    if (order.every((page, i) => page === i)) return setInOrder(true);
    onDone({
      order,
      pages: entries.length,
      answered: entries.filter((e) => e.confirmed && !e.unnumbered).length,
      unnumbered: entries.filter((e) => e.unnumbered).length,
    });
  };

  const width = stage.kind === "read" ? 480 : 760;
  return (
    <Dialog isOpen purpose="form" width={width} maxHeight="90vh" onOpenChange={(open) => !open && (stage.kind === "read" ? stop() : onDone(null))}>
      <div className="modal-body organize-body">
        <DialogHeader title={TITLE} />
        {stage.kind === "mark" && (
          <>
            <p>Drag a rectangle over the place where the page number is printed. The program reads this area on each page. This occurs on this computer.</p>
            <div className="organize-split">
              <Marker engine={engine} pages={pages} index={looking} area={area} mirror={mirror} zoom={zoom} onZoom={setZoom} onArea={setArea} onLook={setLooking} />
              <div className="organize-fields">
                <CheckboxInput label="Facing pages: mirror the area on even pages" value={mirror} onChange={setMirror} />
                <PageRangeField value={choice} onChange={setChoice} pageCount={pages.length} current={current} />
                {failure && (
                  <p className="organize-error" role="alert">
                    {failure}
                  </p>
                )}
              </div>
            </div>
            <div className="modal-buttons">
              <Button variant="primary" label="Read page numbers" isDisabled={!chosen.length} onClick={() => void start()} />
              <Button label="Cancel" onClick={() => onDone(null)} />
            </div>
          </>
        )}
        {stage.kind === "read" && (
          <>
            <ProgressBar label={`Page ${Math.min(stage.done + 1, stage.total)} of ${stage.total}`} value={stage.done} max={stage.total} hasValueLabel />
            <div className="modal-buttons">
              <Button label="Cancel" onClick={stop} />
            </div>
          </>
        )}
        {stage.kind === "identify" && (
          <Identify
            key={stage.queue[stage.at]}
            engine={engine}
            pages={pages}
            entries={entries}
            queue={stage.queue}
            at={stage.at}
            focus={areaAt(area, stage.queue[stage.at], mirror)}
            zoom={zoom}
            onZoom={setZoom}
            onChange={change}
            onGo={(at) => setStage({ ...stage, at })}
            onList={() => setStage({ kind: "review" })}
            onCancel={() => onDone(null)}
          />
        )}
        {stage.kind === "review" && (
          <Review
            engine={engine}
            pages={pages}
            entries={entries}
            area={area}
            mirror={mirror}
            placement={placement}
            onPlacement={(value) => {
              setInOrder(false);
              setPlacement(value);
            }}
            onChange={change}
            onIdentify={identify}
            inOrder={inOrder}
            onSubmit={submit}
            onBack={() => setStage({ kind: "mark" })}
            onCancel={() => onDone(null)}
          />
        )}
      </div>
    </Dialog>
  );
}

// ---- A page that the user can enlarge ---------------------------------------------

const ZOOMS = [1, 1.5, 2, 3, 4, 6];

interface ZoomViewProps {
  /** The size of the box, in CSS pixels. At 100% the page fills it. */
  width: number;
  height: number;
  zoom: number;
  onZoom: (zoom: number) => void;
  /** The part of the page to show when the page becomes larger than the box. */
  focus: PageArea;
  children: ReactNode;
}

/** A box that shows a page. The page can be larger than the box, and then the box scrolls. */
function ZoomView({ width, height, zoom, onZoom, focus, children }: ZoomViewProps) {
  const box = useRef<HTMLDivElement>(null);
  /** The point of the page at the center of the box, as fractions of the page. Null: show the focus area. */
  const center = useRef<{ x: number; y: number } | null>(null);
  /** Where the program last put the view. */
  const placed = useRef({ left: 0, top: 0 });
  const [left, top, right, bottom] = focus;

  const change = (next: number) => {
    const el = box.current;
    // The view stays on the focus area until the user moves it.
    const moved = el != null && (Math.abs(el.scrollLeft - placed.current.left) > 1 || Math.abs(el.scrollTop - placed.current.top) > 1);
    center.current =
      el && zoom > 1 && moved
        ? {
            x: (el.scrollLeft + el.clientWidth / 2) / el.scrollWidth,
            y: (el.scrollTop + el.clientHeight / 2) / el.scrollHeight,
          }
        : null;
    onZoom(next);
  };
  const step = (by: number) => {
    const at = ZOOMS.reduce((best, z, i) => (Math.abs(z - zoom) < Math.abs(ZOOMS[best] - zoom) ? i : best), 0);
    change(ZOOMS[Math.min(ZOOMS.length - 1, Math.max(0, at + by))]);
  };
  const stepNow = useRef(step);
  stepNow.current = step;

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const to = center.current ?? {
      x: (left + right) / 2,
      y: (top + bottom) / 2,
    };
    el.scrollLeft = to.x * el.scrollWidth - el.clientWidth / 2;
    el.scrollTop = to.y * el.scrollHeight - el.clientHeight / 2;
    placed.current = { left: el.scrollLeft, top: el.scrollTop };
  }, [zoom, left, top, right, bottom]);

  // Ctrl and the wheel change the size. React's wheel listener cannot stop the zoom of the whole window.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      stepNow.current(e.deltaY < 0 ? 1 : -1);
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);

  return (
    <>
      <div ref={box} className="collate-zoom-view" style={{ width, height }}>
        {children}
      </div>
      <div className="collate-zoom" role="group" aria-label="Page size">
        <Button size="sm" label="Zoom out" isDisabled={zoom <= ZOOMS[0]} onClick={() => step(-1)}>
          −
        </Button>
        <span role="status">{Math.round(zoom * 100)}%</span>
        <Button size="sm" label="Zoom in" isDisabled={zoom >= ZOOMS[ZOOMS.length - 1]} onClick={() => step(1)}>
          +
        </Button>
      </div>
    </>
  );
}

// ---- Marking the area -----------------------------------------------------------

interface MarkerProps {
  engine: EngineClient;
  pages: PageInfo[];
  index: number;
  area: PageArea;
  mirror: boolean;
  zoom: number;
  onZoom: (zoom: number) => void;
  onArea: (area: PageArea) => void;
  onLook: (index: number) => void;
}

const clamp = (n: number) => Math.min(1, Math.max(0, n));

/** A page with the rectangle on it, and the means to look at other pages. */
function Marker({ engine, pages, index, area, mirror, zoom, onZoom, onArea, onLook }: MarkerProps) {
  const page = pages[index];
  const scale = fitScale(page, 360, 420);
  const from = useRef<{ x: number; y: number } | null>(null);
  const shown = areaAt(area, index, mirror);
  /** Take an area as drawn on this page: a mirrored page's is turned back. */
  const set = (next: PageArea) => onArea(areaAt(next, index, mirror));

  const place = (e: PointerEvent<HTMLElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    return {
      x: clamp((e.clientX - box.left) / box.width),
      y: clamp((e.clientY - box.top) / box.height),
    };
  };
  const drag = (e: PointerEvent<HTMLElement>) => {
    const start = from.current;
    if (!start) return;
    const to = place(e);
    // A click, or a very small movement, is not a rectangle.
    if (Math.abs(to.x - start.x) < 0.02 || Math.abs(to.y - start.y) < 0.01) return;
    set([Math.min(start.x, to.x), Math.min(start.y, to.y), Math.max(start.x, to.x), Math.max(start.y, to.y)]);
  };
  const keys = (e: KeyboardEvent<HTMLElement>) => {
    const dx = e.key === "ArrowLeft" ? -0.01 : e.key === "ArrowRight" ? 0.01 : 0;
    const dy = e.key === "ArrowUp" ? -0.01 : e.key === "ArrowDown" ? 0.01 : 0;
    if (!dx && !dy) return;
    e.preventDefault();
    const [left, top, right, bottom] = shown;
    if (e.shiftKey) return set([left, top, Math.min(1, Math.max(left + 0.02, right + dx)), Math.min(1, Math.max(top + 0.01, bottom + dy))]);
    const x = Math.min(1 - right, Math.max(-left, dx));
    const y = Math.min(1 - bottom, Math.max(-top, dy));
    set([left + x, top + y, right + x, bottom + y]);
  };

  return (
    <div className="organize-stage">
      <ZoomView width={page.width * scale} height={page.height * scale} zoom={zoom} onZoom={onZoom} focus={shown}>
        <div
          className="collate-mark"
          tabIndex={0}
          role="group"
          aria-label="Page number area. Press the arrow keys to move it. Hold Shift to change its size."
          onKeyDown={keys}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
            e.currentTarget.focus();
            from.current = place(e);
          }}
          onPointerMove={drag}
          onPointerUp={() => (from.current = null)}
          onPointerCancel={() => (from.current = null)}
        >
          <PagePicture engine={engine} index={index} page={page} scale={scale * zoom}>
            <span
              className="collate-rectangle"
              style={{
                left: `${shown[0] * 100}%`,
                top: `${shown[1] * 100}%`,
                width: `${(shown[2] - shown[0]) * 100}%`,
                height: `${(shown[3] - shown[1]) * 100}%`,
              }}
            />
          </PagePicture>
        </div>
      </ZoomView>
      <div className="collate-stepper">
        <Button size="sm" label="Previous page" isDisabled={index === 0} onClick={() => onLook(index - 1)} />
        <span>
          Page {index + 1} of {pages.length}
        </span>
        <Button size="sm" label="Next page" isDisabled={index === pages.length - 1} onClick={() => onLook(index + 1)} />
      </div>
    </div>
  );
}

// ---- Asking about one page --------------------------------------------------------

interface IdentifyProps {
  engine: EngineClient;
  pages: PageInfo[];
  entries: CollateEntry[];
  queue: number[];
  at: number;
  /** Where the page number is on this page. An enlarged page shows this part first. */
  focus: PageArea;
  zoom: number;
  onZoom: (zoom: number) => void;
  onChange: (page: number, patch: Partial<CollateEntry>) => void;
  onGo: (at: number) => void;
  onList: () => void;
  onCancel: () => void;
}

/** One page the program could not place, shown whole, with the question about it. */
function Identify({ engine, pages, entries, queue, at, focus, zoom, onZoom, onChange, onGo, onList, onCancel }: IdentifyProps) {
  const page = queue[at];
  const entry = entries.find((e) => e.page === page)!;
  const number = numberFor(entry);
  const [text, setText] = useState(entry.unnumbered ? "" : (entry.typed ?? entry.found?.shown ?? ""));
  const [wrong, setWrong] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // After the dialog has placed its own focus.
    const frame = requestAnimationFrame(() => field.current?.select());
    return () => cancelAnimationFrame(frame);
  }, []);

  /** On to the next page that still needs an answer, or to the list when there is none after this one. */
  const advance = (next: CollateEntry[]) => {
    const open = new Set(needingAnswer(next));
    const to = queue.findIndex((p, i) => i > at && open.has(p));
    if (to >= 0) onGo(to);
    else onList();
  };
  const answer = (patch: Partial<CollateEntry>) => {
    onChange(page, patch);
    advance(entries.map((e) => (e.page === page ? { ...e, ...patch } : e)));
  };
  const use = () => {
    if (!pageNumberIn(text)) return setWrong(true);
    answer({ typed: text, confirmed: true, unnumbered: false });
  };

  const same = duplicates(entries).get(page);
  const places = same?.map((p) => p + 1);
  const question =
    same && !entry.confirmed
      ? `Positions ${listOf(places!.map(String))} ${same.length === 2 ? "both" : "all"} read as ${number!.shown}. This is the page at position ${page + 1}.`
      : entry.unnumbered
        ? `Page at position ${page + 1}. You said that this page has no number.`
        : number
          ? `Page at position ${page + 1}. Its page number is ${number.shown}.`
          : `Page at position ${page + 1}. The program found no page number.`;
  const size = pages[page];
  const fit = fitScale(size, 400, 500);

  return (
    <form
      className="collate-form"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        use();
      }}
    >
      <div className="organize-split">
        <div className="organize-stage">
          <ZoomView width={size.width * fit} height={size.height * fit} zoom={zoom} onZoom={onZoom} focus={focus}>
            <PagePicture engine={engine} index={page} page={size} scale={fit * zoom} />
          </ZoomView>
        </div>
        <div className="organize-fields">
          <div className="collate-stepper">
            <Button size="sm" label="Back" isDisabled={at === 0} onClick={() => onGo(at - 1)} />
            <span role="status">
              {at + 1} of {queue.length}
            </span>
            <Button size="sm" label="Next" isDisabled={at === queue.length - 1} onClick={() => onGo(at + 1)} />
          </div>
          <p className="collate-question">{question}</p>
          <TextInput
            ref={field}
            label="Page number"
            autoComplete="off"
            value={text}
            onChange={(value) => {
              setText(value);
              setWrong(false);
            }}
            status={
              wrong
                ? {
                    type: "error",
                    message: "Type a page number, for example 12 or iv.",
                  }
                : undefined
            }
          />
          <div className="collate-answers">
            <Button type="submit" variant="primary" label="Use this number" />
            <Button label="This page has no number" onClick={() => answer({ unnumbered: true, typed: null, confirmed: true })} />
            <Button label="Skip" onClick={() => advance(entries)} />
          </div>
        </div>
      </div>
      <div className="modal-buttons">
        <Button label="Show the list" onClick={onList} />
        <Button label="Cancel" onClick={onCancel} />
      </div>
    </form>
  );
}

// ---- The list of pages --------------------------------------------------------------

interface ReviewProps {
  engine: EngineClient;
  pages: PageInfo[];
  entries: CollateEntry[];
  area: PageArea;
  mirror: boolean;
  placement: Unnumbered;
  onPlacement: (value: Unnumbered) => void;
  onChange: (page: number, patch: Partial<CollateEntry>) => void;
  onIdentify: (page?: number) => void;
  /** The user asked for an order that the pages have already. */
  inOrder: boolean;
  onSubmit: () => void;
  onBack: () => void;
  onCancel: () => void;
}

function Review({ engine, pages, entries, area, mirror, placement, onPlacement, onChange, onIdentify, inOrder, onSubmit, onBack, onCancel }: ReviewProps) {
  const open = new Set(needingAnswer(entries));
  const twice = duplicates(entries);
  const numbers = entries.map(numberFor);
  const repeated = [...new Set(entries.filter((e) => twice.has(e.page)).map((e) => numberFor(e)!.shown))];
  const missing = missingRuns(numbers);
  const unnumbered = entries.filter((e) => e.unnumbered).length;
  const summary = [
    `${count(entries.length, "page", "pages")}.`,
    open.size ? `${count(open.size, "page needs", "pages need")} an answer.` : "",
    unnumbered ? `${count(unnumbered, "page has", "pages have")} no number.` : "",
    repeated.length ? `Numbers on more than one page: ${repeated.slice(0, 8).join(", ")}${repeated.length > 8 ? ` and ${repeated.length - 8} more` : ""}.` : "",
    missing.length ? `Missing numbers: ${formatRuns(missing)}.` : "",
  ];
  return (
    <form
      className="collate-form"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (canOrder(entries)) onSubmit();
      }}
    >
      <div className="collate-review">
        <div className="collate-summary">
          <p role="status">{summary.filter(Boolean).join(" ")}</p>
          {open.size > 0 && <Button size="sm" label="Answer now" onClick={() => onIdentify()} />}
        </div>
        {unnumbered > 0 && (
          <RadioList label="Pages with no number" value={placement} onChange={(value) => onPlacement(value as Unnumbered)}>
            <RadioListItem label="Keep after the page before them" value="follow" />
            <RadioListItem label="Move to the end" value="end" />
          </RadioList>
        )}
        <div className="collate-list">
          <table className="organize-table collate-table">
            <thead>
              <tr>
                <th>Position</th>
                <th>Image of the area</th>
                <th>Page number</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => (
                <tr key={entry.page}>
                  <td>{entry.page + 1}</td>
                  <td>
                    <AreaImage engine={engine} index={entry.page} page={pages[entry.page]} area={areaAt(area, entry.page, mirror)} />
                  </td>
                  <td>
                    <input
                      className="collate-number"
                      aria-label={`Page number at position ${entry.page + 1}`}
                      autoComplete="off"
                      value={entry.unnumbered ? "" : (entry.typed ?? entry.found?.shown ?? "")}
                      onChange={(e) =>
                        onChange(entry.page, {
                          typed: e.target.value,
                          confirmed: true,
                          unnumbered: false,
                        })
                      }
                    />
                  </td>
                  <td>
                    {open.has(entry.page) ? (
                      <button type="button" className="collate-ask" aria-label={`Position ${entry.page + 1} needs an answer`} onClick={() => onIdentify(entry.page)}>
                        Needs an answer
                      </button>
                    ) : entry.unnumbered ? (
                      "No number"
                    ) : twice.has(entry.page) ? (
                      "Duplicate"
                    ) : (
                      ""
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {inOrder && <p role="alert">The pages are already in order.</p>}
      </div>
      <div className="modal-buttons">
        <span className="push-right">
          <Button label="Change the area" onClick={onBack} />
        </span>
        <Button type="submit" variant="primary" label="Sort pages" isDisabled={!canOrder(entries)} />
        <Button label="Cancel" onClick={onCancel} />
      </div>
    </form>
  );
}
