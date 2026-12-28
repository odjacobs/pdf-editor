import { useId, useMemo, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { RedactHit, RedactPattern } from "../../engine/protect-types";
import { Frame } from "../organize/fields";
import { inRange, resolveRanges, type PageChoice } from "../organize/helpers";
import { PageRangeField } from "../organize/PageRangeField";
import { useVisibleRange } from "../virtual";
import {
  hitRows,
  patternsFrom,
  plural,
  regexError,
  SIMPLE_PATTERNS,
  splitContext,
  type FindForm,
  type HitRow,
} from "./protect";
import "./protect.css";

/** Height of every row of the results, in CSS pixels; protect.css has the same. */
const ROW = 28;

export interface RedactFindDialogProps {
  open: boolean;
  pageCount: number;
  /** Zero-based page being looked at. */
  current: number;
  /** Look on these zero-based pages. */
  find: (patterns: RedactPattern[], pages: number[]) => Promise<RedactHit[]>;
  onMark: (hits: RedactHit[]) => void;
  onClose: () => void;
}

/** Search for words and patterns, and mark what is found for redaction. */
export function RedactFindDialog(props: RedactFindDialogProps) {
  return props.open ? <Find {...props} /> : null;
}

type Search = { state: "idle" } | { state: "searching" } | { state: "failed"; message: string } | { state: "done"; hits: RedactHit[] };

function Find({ pageCount, current, find, onMark, onClose }: RedactFindDialogProps) {
  const [form, setForm] = useState<FindForm>({
    mode: "words",
    words: "",
    matchCase: false,
    wholeWord: false,
    kinds: [],
    regex: "",
  });
  const [choice, setChoice] = useState<PageChoice>({ which: "all", text: "", subset: "all" });
  const [search, setSearch] = useState<Search>({ state: "idle" });
  /** The places in the hits that are left out. */
  const [left, setLeft] = useState<Set<number>>(new Set());
  /** Which search is wanted: an answer to an older one is dropped. */
  const run = useRef(0);
  const wordsId = useId();

  // What was found no longer answers what is asked.
  const forget = () => {
    run.current++;
    setSearch({ state: "idle" });
    setLeft(new Set());
  };
  const change = (patch: Partial<FindForm>) => {
    setForm((f) => ({ ...f, ...patch }));
    forget();
  };

  const patterns = patternsFrom(form);
  const ranges = resolveRanges(choice, pageCount, current);
  const askable = !("error" in patterns) && !("error" in ranges);
  const hits = search.state === "done" ? search.hits : null;
  const chosen = hits ? hits.filter((_, i) => !left.has(i)) : [];
  const badRegex = form.mode === "regex" && form.regex ? regexError(form.regex) : null;

  const start = () => {
    if ("error" in patterns || "error" in ranges) return;
    const pages = Array.from({ length: pageCount }, (_, p) => p).filter((p) => ranges.some((r) => inRange(r, p)));
    const mine = ++run.current;
    setSearch({ state: "searching" });
    setLeft(new Set());
    find(patterns, pages).then(
      (found) => mine === run.current && setSearch({ state: "done", hits: found }),
      (error) =>
        mine === run.current &&
        setSearch({ state: "failed", message: error instanceof Error ? error.message : String(error) }),
    );
  };

  const found = !!hits?.length;

  return (
    <Frame
      title="Find text to redact"
      width={720}
      action={found ? `Mark ${chosen.length.toLocaleString("en-US")} for redaction` : "Find"}
      valid={found ? chosen.length > 0 : askable && search.state !== "searching"}
      onSubmit={() => (found ? onMark(chosen) : start())}
      onCancel={onClose}
    >
      <p>This step removes nothing. It only marks the text that you select. Examine the marks, then apply them.</p>
      <RadioList
        label="Find"
        orientation="horizontal"
        value={form.mode}
        onChange={(mode) => change({ mode: mode as FindForm["mode"] })}
      >
        <RadioListItem value="words" label="Words or phrases" />
        <RadioListItem value="patterns" label="A type of information" />
        <RadioListItem value="regex" label="Regular expression" />
      </RadioList>

      {form.mode === "words" && (
        <>
          <div className="protect-area">
            <label htmlFor={wordsId}>Words or phrases, one on each line</label>
            <textarea id={wordsId} rows={3} value={form.words} spellCheck={false} onChange={(e) => change({ words: e.target.value })} />
          </div>
          <div className="protect-row">
            <CheckboxInput label="Match case" value={form.matchCase} onChange={(matchCase) => change({ matchCase })} />
            <CheckboxInput label="Whole words only" value={form.wholeWord} onChange={(wholeWord) => change({ wholeWord })} />
          </div>
        </>
      )}
      {form.mode === "patterns" && (
        <fieldset className="protect-group protect-kinds">
          <legend>Types of information</legend>
          {SIMPLE_PATTERNS.map(({ kind, label }) => (
            <CheckboxInput
              key={kind}
              label={label}
              value={form.kinds.includes(kind)}
              onChange={(on) => change({ kinds: on ? [...form.kinds, kind] : form.kinds.filter((k) => k !== kind) })}
            />
          ))}
        </fieldset>
      )}
      {form.mode === "regex" && (
        <>
          <TextInput
            label="Regular expression"
            description="The program applies it to each line of text."
            value={form.regex}
            autoComplete="off"
            hasSpellCheck={false}
            onChange={(regex) => change({ regex })}
            status={badRegex ? { type: "error", message: badRegex } : undefined}
          />
          <CheckboxInput label="Match case" value={form.matchCase} onChange={(matchCase) => change({ matchCase })} />
        </>
      )}

      <PageRangeField
        value={choice}
        onChange={(next) => {
          setChoice(next);
          forget();
        }}
        pageCount={pageCount}
        current={current}
      />

      {found && <Button label="Find again" onClick={start} />}
      <p role="status">
        {search.state === "searching" && "Search in progress"}
        {hits && !hits.length && "The program found no results. It cannot find text in images, for example in a scan without recognized text."}
        {found && `${plural(hits.length, "match", "matches")} found, ${chosen.length.toLocaleString("en-US")} selected.`}
      </p>
      {search.state === "failed" && (
        <p className="organize-error" role="alert">
          The search failed: {search.message}
        </p>
      )}
      {found && (
        <>
          <div className="protect-row">
            <Button label="Select all" size="sm" onClick={() => setLeft(new Set())} />
            <Button label="Select none" size="sm" onClick={() => setLeft(new Set(hits.map((_, i) => i)))} />
          </div>
          <Results
            hits={hits}
            left={left}
            onToggle={(index) =>
              setLeft((old) => {
                const next = new Set(old);
                if (!next.delete(index)) next.add(index);
                return next;
              })
            }
          />
        </>
      )}
    </Frame>
  );
}

function Results({ hits, left, onToggle }: { hits: RedactHit[]; left: Set<number>; onToggle: (index: number) => void }) {
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  const rows = useMemo(() => hitRows(hits), [hits]);
  const layout = useMemo(() => rows.map((_, i) => ({ top: i * ROW, height: ROW })), [rows]);
  const [first, last] = useVisibleRange(panel, layout);
  /** The row with the focus stays in the page when scrolled away, so the focus is not lost. */
  const [kept, setKept] = useState<number | null>(null);

  const drawn: number[] = [];
  for (let i = first; i <= last; i++) drawn.push(i);
  if (kept !== null && kept < rows.length && !drawn.includes(kept)) drawn.push(kept);
  drawn.sort((a, b) => a - b);

  const row = (r: HitRow, i: number) => {
    const style = { top: i * ROW };
    if (r.kind === "page") {
      return (
        <div key={`p${r.page}`} className="protect-hit protect-hit-page" style={style}>
          Page {r.page + 1} ({r.count})
        </div>
      );
    }
    const { before, match, after } = splitContext(r.hit.context, r.hit.text);
    return (
      <label key={r.index} className="protect-hit" style={style} title={r.hit.context}>
        <input
          type="checkbox"
          checked={!left.has(r.index)}
          onChange={() => onToggle(r.index)}
          onFocus={() => setKept(i)}
        />
        <span>
          {before}
          <strong>{match}</strong>
          {after}
          <span className="organize-hidden">, page {r.hit.page + 1}</span>
        </span>
      </label>
    );
  };

  return (
    <div ref={setPanel} className="protect-hits" role="group" aria-label="Matches">
      <div style={{ height: rows.length * ROW, position: "relative" }}>{drawn.map((i) => row(rows[i], i))}</div>
    </div>
  );
}
