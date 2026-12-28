import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "@astryxdesign/core/Button";
import { TextInput } from "@astryxdesign/core/TextInput";
import { ToggleButton } from "@astryxdesign/core/ToggleButton";
import { ChevronDown, ChevronUp } from "lucide-react";
import type { SearchHit } from "../../engine/types";
import { slotAt, useLongScroll, type Slot } from "../virtual";
import { MIN_QUERY, pageIndex, type ActiveHit, type useSearch } from "./useSearch";
import "./search.css";

/** Height of every row, headings included; the same as in search.css. */
const ROW = 24;
/** Rows kept beyond each end of the view. */
const OVERSCAN = 12;
/** Characters of the text before a match that are shown, so the match itself is not cut off. */
const LEAD = 20;

const count = (n: number, one: string) => `${n.toLocaleString()} ${one}${n === 1 ? "" : "s"}`;

const lead = (before: string) => (before.length > LEAD ? `…${before.slice(-LEAD)}` : before);

interface Props {
  search: ReturnType<typeof useSearch>;
  /** Show this hit in the viewer. */
  onGoTo: (page: number, hit: SearchHit) => void;
  autoFocus?: boolean;
  /** Shown under the options: the fields for replacing what is found. */
  replace?: ReactNode;
}

/** The search box, its options, and the list of everything found, page by page. */
export function SearchPanel({ search, onGoTo, autoFocus, replace }: Props) {
  const { query, options, pages, total, running, active, generation, hitsOn } = search;
  const id = useId();
  const [list, setList] = useState<HTMLDivElement | null>(null);
  const [firstRow, setFirstRow] = useState(0);
  const [viewHeight, setViewHeight] = useState(0);
  /** The active hit the viewer was last sent to from here. */
  const visited = useRef<ActiveHit | null>(null);
  /** Set by Enter on a new query: go to the first hit once there is one. */
  const awaited = useRef(false);

  /**
   * Where each page's group of rows (its heading, then its hits) sits. One
   * entry per page rather than per hit, so it stays cheap to rebuild while
   * results arrive.
   */
  const groups = useMemo(() => {
    let top = 0;
    return pages.map((page): Slot => {
      const slot = { top, height: (hitsOn(page).length + 1) * ROW };
      top += slot.height;
      return slot;
    });
  }, [pages]); // eslint-disable-line react-hooks/exhaustive-deps
  const height = (total + pages.length) * ROW;
  const long = useLongScroll(list, height, (offset) => setFirstRow(Math.floor(offset / ROW)));

  useEffect(() => {
    if (!list) return;
    const resize = new ResizeObserver(() => setViewHeight(list.clientHeight));
    resize.observe(list);
    return () => resize.disconnect();
  }, [list]);

  // Results arrive out of order. Keep the rows in view where they are when
  // others are added above them, and start a new search at the top.
  const before = useRef({ pages, groups, generation });
  useLayoutEffect(() => {
    const old = before.current;
    before.current = { pages, groups, generation };
    if (!list) return;
    if (old.generation !== generation) {
      visited.current = null;
      return long.scrollTo(0);
    }
    const offset = long.offset();
    if (offset <= 0 || !old.groups.length || old.groups === groups) return;
    const i = slotAt(old.groups, offset);
    const slot = groups[pageIndex(pages, old.pages[i])];
    if (!slot) return;
    const to = slot.top + offset - old.groups[i].top;
    if (to !== offset) long.scrollTo(to);
  }, [list, groups, generation]); // eslint-disable-line react-hooks/exhaustive-deps

  // Bring the active row into view when it changes, but not while the user
  // scrolls about and results are still coming in.
  useLayoutEffect(() => {
    if (!list || !active) return;
    const slot = groups[pageIndex(pages, active.page)];
    if (!slot) return;
    const top = slot.top + (active.index + 1) * ROW;
    const offset = long.offset();
    const view = list.clientHeight;
    if (top < offset || top + ROW > offset + view) long.scrollTo(top - (view - ROW) / 2);
  }, [list, active, generation]); // eslint-disable-line react-hooks/exhaustive-deps

  const goTo = (target: ActiveHit | null) => {
    const hit = target && hitsOn(target.page)[target.index];
    if (!target || !hit) return;
    visited.current = target;
    onGoTo(target.page, hit);
  };

  const choose = (page: number, index: number) => {
    search.select(page, index);
    goTo({ page, index });
  };

  useEffect(() => {
    if (awaited.current && active) {
      awaited.current = false;
      goTo(active);
    } else if (!running) {
      awaited.current = false;
    }
  }, [active, running]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Enter in the box: search at once, or move to the next or previous hit. */
  const onEnter = (backwards: boolean) => {
    if (search.submit()) {
      awaited.current = true;
      return;
    }
    // A hit the search chose but the viewer has not been to comes first.
    const unseen = active && (visited.current?.page !== active.page || visited.current.index !== active.index);
    if (unseen && !backwards) goTo(active);
    else goTo(backwards ? search.previous() : search.next());
  };

  const onListKey = (e: React.KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "ArrowDown") goTo(search.next());
    else if (e.key === "ArrowUp") goTo(search.previous());
    else if (e.key === "Enter" || e.key === " ") goTo(active);
    else if (e.key === "Home" && pages.length) choose(pages[0], 0);
    else if (e.key === "End" && pages.length) {
      const page = pages[pages.length - 1];
      choose(page, hitsOn(page).length - 1);
    } else return;
    e.preventDefault();
  };

  const searched = search.pageCount > 0;
  const short = query.trim().length > 0 && [...query.trim()].length < MIN_QUERY;
  const found = total ? `${count(total, "result")} on ${count(pages.length, "page")}` : "The program found no results";
  let status = "";
  if (short) status = `Type a minimum of ${MIN_QUERY} characters`;
  else if (search.failed) status = total ? `The search stopped before the last page. ${found}` : "The search failed";
  else if (running) status = `Page ${search.pagesDone.toLocaleString()} of ${search.pageCount.toLocaleString()}`;
  else if (searched) status = found;

  // Only the rows near the view are in the page.
  const rows = height / ROW;
  const start = Math.max(0, Math.min(firstRow, rows - 1) - OVERSCAN);
  const end = Math.min(rows, firstRow + Math.ceil(viewHeight / ROW) + OVERSCAN);
  const shown = [];
  let activeId: string | undefined;
  for (let row = start, g = groups.length ? slotAt(groups, start * ROW) : 0; row < end; row++) {
    while (row * ROW >= groups[g].top + groups[g].height) g++;
    const page = pages[g];
    const index = row - groups[g].top / ROW - 1;
    const style = { top: row * ROW - long.shift };
    if (index < 0) {
      shown.push(
        <div key={`p${page}`} className="search-heading" style={style} role="presentation" aria-hidden="true">
          Page {page + 1}
        </div>,
      );
      continue;
    }
    const hit = hitsOn(page)[index];
    const selected = active?.page === page && active.index === index;
    const rowId = `${id}-${page}-${index}`;
    if (selected) activeId = rowId;
    shown.push(
      <div
        key={rowId}
        id={rowId}
        className={selected ? "search-hit search-active" : "search-hit"}
        style={style}
        role="option"
        aria-selected={selected}
        aria-label={`Page ${page + 1}: ${hit.before}${hit.match}${hit.after}`}
        // Its place among all the hits: the rows before it, less the headings.
        aria-posinset={row - g}
        aria-setsize={total}
        title={`${hit.before}${hit.match}${hit.after}`}
        onClick={() => choose(page, index)}
      >
        {lead(hit.before)}
        <strong>{hit.match}</strong>
        {hit.after}
      </div>,
    );
  }

  return (
    <section className="search-panel" aria-label="Search">
      <TextInput
        label="Find in document"
        isLabelHidden
        placeholder="Find in document"
        width="100%"
        value={query}
        onChange={(value) => {
          awaited.current = false;
          search.setQuery(value);
        }}
        hasClear
        hasAutoFocus={autoFocus}
        autoComplete="off"
        hasSpellCheck={false}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
          e.preventDefault();
          onEnter(e.shiftKey);
        }}
      />
      <div className="search-options">
        <ToggleButton
          label="Match case"
          size="sm"
          isPressed={!!options.matchCase}
          onPressedChange={(matchCase) => search.setOptions({ ...options, matchCase })}
        />
        <ToggleButton
          label="Whole words"
          size="sm"
          isPressed={!!options.wholeWord}
          onPressedChange={(wholeWord) => search.setOptions({ ...options, wholeWord })}
        />
        <span className="search-gap" />
        <Button
          variant="ghost"
          size="sm"
          label="Previous result"
          tooltip="Previous result (Shift+Enter)"
          icon={<ChevronUp size={16} />}
          isIconOnly
          isDisabled={!total}
          onClick={() => goTo(search.previous())}
        />
        <Button
          variant="ghost"
          size="sm"
          label="Next result"
          tooltip="Next result (Enter)"
          icon={<ChevronDown size={16} />}
          isIconOnly
          isDisabled={!total}
          onClick={() => goTo(search.next())}
        />
      </div>
      {replace}
      <div className="search-status" aria-hidden="true">
        {status}
      </div>
      {/* Announced once as a search starts and once as it ends, not at every page. */}
      <div className="search-announce" role="status">
        {running ? "Search in progress" : status}
      </div>
      <div
        className="search-results"
        ref={setList}
        role="listbox"
        aria-label="Search results"
        aria-busy={running}
        aria-activedescendant={activeId}
        tabIndex={0}
        onKeyDown={onListKey}
      >
        <div className="search-rows" role="presentation" style={{ height: long.height }}>
          {shown}
        </div>
      </div>
    </section>
  );
}
