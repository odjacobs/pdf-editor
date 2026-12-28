import { useCallback, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuDivider, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import { slotAt, useLongScroll, useVisibleRange, type Slot } from "../virtual";
import { CommentCard, type CardActions, type Confirm, type Draft } from "./CommentCard";
import { keyOf, listItems, NO_FILTERS, type Entry, type Filters, type Item, type SortBy } from "./list";
import { authorName, kindName, kindOf, plural } from "./summary";
import type { CommentInfo, CommentSource } from "./types";
import { STRETCH, type useComments } from "./useComments";
import "./comments.css";

/** Height of a page heading, matching .comments-heading. */
const HEADING = 28;
/** What a card is taken to be until it has been measured. */
const CARD = 96;
/** Room for each reply in that guess. */
const REPLY = 60;
/** Keys the app acts on wherever they are pressed, unless they are stopped. */
const APP_KEYS = new Set(["Delete", "Backspace", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"]);

interface Props {
  comments: ReturnType<typeof useComments>;
  source: CommentSource;
  /** The comment selected on the page. */
  selected: { page: number; id: number } | null;
  /** The app goes to the comment and selects it on the page. */
  onSelect: (page: number, comment: CommentInfo) => void;
  /** The current user's name, to show which comments are theirs. */
  author: string;
}

/** A menu that ticks any number of the choices; none ticked means all of them. */
function FilterMenu({
  label,
  choices,
  chosen,
  onChange,
}: {
  label: string;
  choices: { value: string; name: string }[];
  chosen: ReadonlySet<string>;
  onChange: (chosen: ReadonlySet<string>) => void;
}) {
  const ticked = choices.filter((c) => chosen.has(c.value)).length;
  return (
    <DropdownMenu button={{ label: ticked ? `${label} (${ticked})` : label, size: "sm", isDisabled: !choices.length }} menuWidth={200}>
      <DropdownMenuItem label="Show all" isDisabled={!ticked} onClick={() => onChange(new Set())} />
      <DropdownMenuDivider />
      {choices.map(({ value, name }) => (
        <DropdownMenuCheckboxItem
          key={value}
          label={name}
          value={chosen.has(value)}
          onChange={(on) => {
            const next = new Set(chosen);
            if (on) next.add(value);
            else next.delete(value);
            onChange(next);
          }}
        />
      ))}
    </DropdownMenu>
  );
}

/** Every comment in the document with its replies, to search, sort, answer and delete. */
export function CommentsPanel({ comments, source, selected, onSelect, author }: Props) {
  const { pages, total, loading, pagesDone, pageCount, error } = comments;
  const id = useId();
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [sort, setSort] = useState<SortBy>("page");
  const [active, setActive] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  // Typing stays quick while thousands of comments are being filtered.
  const applied = useDeferredValue(filters);
  const list = useMemo(() => listItems(pages, applied, sort), [pages, applied, sort]);
  const { items } = list;
  const indexOf = useMemo(() => new Map(items.map((item, i) => [item.key, i])), [items]);

  const { kinds, authors } = useMemo(() => {
    const kinds = new Set<string>();
    const authors = new Set<string>();
    for (const page of pages) {
      for (const c of page.comments) {
        kinds.add(kindOf(c));
        authors.add(c.author);
      }
    }
    const choices = (values: Set<string>, name: (value: string) => string) =>
      [...values].map((value) => ({ value, name: name(value) })).sort((a, b) => a.name.localeCompare(b.name));
    return { kinds: choices(kinds, kindName), authors: choices(authors, authorName) };
  }, [pages]);

  // ---- Layout ------------------------------------------------------------
  // Only the rows near the view are in the page. Cards differ in height, so
  // each is measured while it is there and guessed until then.

  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  const heights = useRef(new Map<string, number>());
  const [measured, setMeasured] = useState(0);

  const record = useCallback((element: HTMLElement) => {
    const key = element.dataset.row!;
    const height = element.offsetHeight;
    // Nothing is measured in a panel that is not shown.
    if (!height || heights.current.get(key) === height) return false;
    heights.current.set(key, height);
    return true;
  }, []);
  const [observer] = useState(
    () =>
      new ResizeObserver((entries) => {
        let changed = false;
        for (const entry of entries) if (record(entry.target as HTMLElement)) changed = true;
        if (changed) setMeasured((n) => n + 1);
      }),
  );
  const measureRow = useCallback(
    (element: HTMLDivElement | null) => {
      if (!element) return;
      // Measured as it appears, so that no frame shows rows on top of each other.
      if (record(element)) setMeasured((n) => n + 1);
      observer.observe(element);
      return () => observer.unobserve(element);
    },
    [observer, record],
  );

  const layout = useMemo(() => {
    let top = 0;
    return items.map((item): Slot => {
      const guess = item.comment ? CARD + item.comment.replies.length * REPLY : HEADING;
      const slot = { top, height: heights.current.get(item.key) ?? guess };
      top += slot.height;
      return slot;
    });
  }, [items, measured]); // eslint-disable-line react-hooks/exhaustive-deps
  const end = layout.length ? layout[layout.length - 1].top + layout[layout.length - 1].height : 0;
  const long = useLongScroll(panel, end);
  const [first, last] = useVisibleRange(panel, layout, long);

  /** A card to bring into view, until it is there and measured, or the user moves. */
  const reveal = useRef<string | null>(null);
  /** A card to give the keyboard to once it is in the page. */
  const wantFocus = useRef<string | null>(null);

  // Keep the rows in view where they are when those above change height or
  // number, then see to any card that is to be shown.
  const before = useRef({ items, layout, sort, applied });
  useLayoutEffect(() => {
    const old = before.current;
    before.current = { items, layout, sort, applied };
    if (!panel) return;
    if (old.sort !== sort || old.applied !== applied) {
      long.scrollTo(0);
      reveal.current = selected ? keyOf(selected.page, selected.id) : null;
    } else if (old.layout !== layout) {
      const offset = long.offset();
      if (offset > 0 && old.layout.length) {
        const i = slotAt(old.layout, offset);
        const slot = layout[indexOf.get(old.items[i].key) ?? -1];
        if (slot) {
          const to = slot.top + offset - old.layout[i].top;
          if (to !== offset) long.scrollTo(to);
        }
      }
    }
    const slot = reveal.current === null ? undefined : layout[indexOf.get(reveal.current) ?? -1];
    if (!slot) return;
    const offset = long.offset();
    const view = panel.clientHeight;
    // All of it if it fits, its top if it does not.
    let to = offset;
    if (slot.top < offset || slot.height > view) to = slot.top - (items[0]?.comment ? 0 : HEADING);
    else if (slot.top + slot.height > offset + view) to = slot.top + slot.height - view;
    to = Math.max(0, Math.min(to, end - view));
    if (Math.abs(to - offset) > 1) long.scrollTo(to);
    else if (heights.current.has(reveal.current!)) reveal.current = null;
  });

  useLayoutEffect(() => {
    if (wantFocus.current === null || !panel) return;
    const card = panel.querySelector<HTMLElement>(`[data-card="${wantFocus.current}"]`);
    if (!card) return;
    wantFocus.current = null;
    card.focus({ preventScroll: true });
  });

  // A selection made elsewhere (on the page) is shown here; one made here is already in view.
  const selectedKey = selected ? keyOf(selected.page, selected.id) : null;
  const chosenHere = useRef<string | null>(null);
  const [, setAsked] = useState(0);
  useEffect(() => {
    if (selectedKey === null || chosenHere.current === selectedKey) {
      chosenHere.current = null;
      return;
    }
    chosenHere.current = null;
    reveal.current = selectedKey;
    setActive(selectedKey);
    setAsked((n) => n + 1);
  }, [selectedKey]);

  // ---- What can be done --------------------------------------------------

  const entryAt = (key: string | null): Entry | null => {
    const item = key === null ? undefined : items[indexOf.get(key) ?? -1];
    return item?.comment ? item : null;
  };
  const cards = () => items.filter((item): item is Entry => item.comment !== null);

  const choose = (entry: Entry) => {
    setActive(entry.key);
    if (entry.key !== selectedKey) chosenHere.current = entry.key;
    onSelect(entry.page, entry.comment);
  };

  const focusCard = (key: string) => {
    setActive(key);
    wantFocus.current = key;
    reveal.current = key;
    setAsked((n) => n + 1);
  };

  /** Ask for a change, keeping what was typed if it cannot be made. */
  const run = async (change: () => Promise<void>, done: () => void) => {
    setBusy(true);
    setFailed(null);
    try {
      await change();
      done();
    } catch (reason) {
      setFailed(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  const actions: CardActions = {
    draft: (next) => {
      // Closing the box gives the keyboard back to its card.
      if (!next && draft) focusCard(draft.key);
      if (next) setActive(next.key);
      setConfirm(null);
      setDraft(next);
    },
    submit: () => {
      const entry = entryAt(draft?.key ?? null);
      if (!draft || !entry || busy) return;
      const { page, comment } = entry;
      const { text } = draft;
      // A comment's own text may be emptied; a reply must say something.
      if (draft.kind !== "edit" && !text.trim()) return;
      let change: () => Promise<void>;
      if (draft.kind === "editReply") {
        const { replyId } = draft;
        change = () => source.setReply(page, replyId, text);
      } else if (draft.kind === "reply") change = () => source.addReply(page, comment.id, text);
      else change = () => source.setText(page, comment.id, text);
      void run(change, () => {
        setDraft(null);
        focusCard(entry.key);
      });
    },
    confirm: (next) => {
      if (!next && confirm) focusCard(confirm.key);
      if (next) setActive(next.key);
      setConfirm(next);
    },
    remove: (replyId) => {
      const entry = entryAt(confirm?.key ?? null);
      if (!entry || busy) return;
      const { page, comment, key } = entry;
      if (replyId !== null) {
        void run(
          () => source.removeReply(page, replyId),
          () => {
            setConfirm(null);
            focusCard(key);
          },
        );
        return;
      }
      // The keyboard goes to the card after the deleted one, or the one before.
      const all = cards();
      const at = all.findIndex((e) => e.key === key);
      const next = all[at + 1] ?? all[at - 1];
      void run(
        () => source.remove(page, comment.id),
        () => {
          setConfirm(null);
          setDraft((d) => (d?.key === key ? null : d));
          if (next) focusCard(next.key);
        },
      );
    },
    toggle: (textKey) =>
      setExpanded((old) => {
        const next = new Set(old);
        if (!next.delete(textKey)) next.add(textKey);
        return next;
      }),
  };

  const cardOf = (target: EventTarget) => (target as Element).closest<HTMLElement>("[data-card]")?.dataset.card ?? null;

  const onClick = (e: React.MouseEvent) => {
    const entry = entryAt(cardOf(e.target));
    if (!entry) return;
    setActive(entry.key);
    // Buttons and text boxes do their own thing; dragging to copy text is not a click.
    if ((e.target as Element).closest("button, textarea, .comments-confirm") || window.getSelection()?.toString()) return;
    choose(entry);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    reveal.current = null;
    // Keys pressed on a button or in a text box inside a card are theirs.
    const target = e.target as HTMLElement;
    const entry = entryAt(target.dataset.card ?? null);
    if (!entry) return;
    const all = cards();
    const at = all.findIndex((c) => c.key === entry.key);
    const move = (to: number) => focusCard(all[Math.min(all.length - 1, Math.max(0, to))].key);
    const keys: Record<string, () => void> = {
      ArrowUp: () => move(at - 1),
      ArrowDown: () => move(at + 1),
      Home: () => move(0),
      End: () => move(all.length - 1),
      Enter: () => choose(entry),
      Delete: () => actions.confirm({ key: entry.key, replyId: null }),
      r: () => actions.draft({ kind: "reply", key: entry.key, text: "" }),
      R: () => actions.draft({ kind: "reply", key: entry.key, text: "" }),
    };
    const handle = keys[e.key];
    if (!handle) return;
    e.preventDefault();
    handle();
  };

  /** The app deletes the selected annotation on Delete and moves through the document with the others: not from here. */
  const keepKeys = (e: React.KeyboardEvent) => {
    if (!e.ctrlKey && !e.metaKey && APP_KEYS.has(e.key)) e.stopPropagation();
  };

  // ---- What is shown -----------------------------------------------------

  const activeKey = entryAt(active)?.key ?? null;
  const tabKey = activeKey ?? items.slice(first).find((item) => item.comment)?.key ?? null;

  // Cards with the keyboard or something half written stay, however far away.
  const drawn = new Set<number>();
  for (let i = first; i <= last; i++) drawn.add(i);
  for (const key of [tabKey, draft?.key, confirm?.key]) {
    const i = key ? indexOf.get(key) : undefined;
    if (i !== undefined) drawn.add(i);
  }
  const now = Date.now();

  const row = (item: Item, i: number) => (
    <div key={item.key} ref={measureRow} data-row={item.key} className="comments-row" role="listitem" style={{ top: layout[i].top - long.shift }}>
      {item.comment ? (
        <CommentCard
          itemKey={item.key}
          page={item.page}
          comment={item.comment}
          showPage={sort !== "page"}
          author={author}
          now={now}
          active={item.key === activeKey}
          tabbable={item.key === tabKey}
          selected={item.key === selectedKey}
          draft={draft?.key === item.key ? draft : null}
          confirm={confirm?.key === item.key ? confirm : null}
          busy={busy}
          expanded={expanded}
          actions={actions}
        />
      ) : (
        <h3 className="comments-heading">Page {item.page + 1}</h3>
      )}
    </div>
  );

  const filtered = list.comments < total;
  const onPages = plural(list.pages, "page");
  let status = "";
  // A single stretch of pages is read too quickly to be worth announcing.
  if (loading && (!total || pageCount > STRETCH)) {
    status = `Page ${pagesDone.toLocaleString()} of ${pageCount.toLocaleString()}`;
  } else if (total) {
    status = filtered
      ? `${list.comments.toLocaleString()} of ${plural(total, "comment")} on ${onPages}`
      : `${plural(total, "comment")} on ${onPages}`;
  }

  return (
    <section className="comments-panel" aria-label="Comments" onKeyDown={keepKeys}>
      <TextInput
        label="Filter comments"
        isLabelHidden
        placeholder="Filter comments"
        width="100%"
        value={filters.text}
        onChange={(text) => setFilters((f) => ({ ...f, text }))}
        hasClear
        autoComplete="off"
      />
      <div className="comments-options">
        <div className="comments-filter">
          <FilterMenu label="Type" choices={kinds} chosen={filters.kinds} onChange={(kinds) => setFilters((f) => ({ ...f, kinds }))} />
        </div>
        <div className="comments-filter">
          <FilterMenu label="Author" choices={authors} chosen={filters.authors} onChange={(authors) => setFilters((f) => ({ ...f, authors }))} />
        </div>
        <div className="comments-sort">
          <Selector
            label="Sort by"
            isLabelHidden
            size="sm"
            width="100%"
            options={[
              { value: "page", label: "Sort by page" },
              { value: "date", label: "Sort by date" },
              { value: "author", label: "Sort by author" },
              { value: "type", label: "Sort by type" },
            ]}
            value={sort}
            onChange={(value) => setSort(value as SortBy)}
          />
        </div>
      </div>
      <div className="comments-status" id={`${id}-status`} aria-hidden="true">
        {status}
      </div>
      {/* Announced once as loading starts and once as it ends, not at every stretch. */}
      <div className="comments-announce" role="status">
        {loading && pageCount > STRETCH ? "The program reads the comments…" : status}
      </div>
      {error !== null && (
        <p className="comments-note comments-error" role="alert">
          The program cannot read the comments: {error}
        </p>
      )}
      {failed !== null && (
        <p className="comments-note comments-error" role="alert">
          The action failed: {failed}
        </p>
      )}
      {!total && !loading && error === null && <p className="comments-note">This document has no comments.</p>}
      {total > 0 && !items.length && (
        <div className="comments-note">
          <p>No comments match.</p>
          <Button label="Clear filters" size="sm" onClick={() => setFilters(NO_FILTERS)} />
        </div>
      )}
      <div
        className="comments-list"
        ref={setPanel}
        role="list"
        aria-label="Comments"
        aria-describedby={`${id}-status`}
        aria-busy={loading}
        onClick={onClick}
        onKeyDown={onKeyDown}
        onFocus={(e) => {
          const key = cardOf(e.target);
          if (key) setActive(key);
        }}
        onWheel={() => (reveal.current = null)}
        onPointerDown={() => (reveal.current = null)}
      >
        <div className="comments-rows" role="presentation" style={{ height: long.height }}>
          {[...drawn].sort((a, b) => a - b).map((i) => items[i] && row(items[i], i))}
        </div>
      </div>
    </section>
  );
}
