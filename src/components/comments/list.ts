// Which comments the panel shows, and in what order. No React here.
import { authorName, byPosition, kindName, kindOf, timeOf } from "./summary";
import type { CommentInfo, PageComments } from "./types";

export type SortBy = "page" | "date" | "author" | "type";

export interface Filters {
  text: string;
  /** Kinds and authors to show; an empty set shows all of them. */
  kinds: ReadonlySet<string>;
  authors: ReadonlySet<string>;
}

export const NO_FILTERS: Filters = { text: "", kinds: new Set(), authors: new Set() };

/** A comment and the page it is on. */
export interface Entry {
  key: string;
  page: number;
  comment: CommentInfo;
}

/** One row of the list: a page's heading, or a comment's card. */
export type Item = { key: string; page: number; comment: null } | Entry;

export const keyOf = (page: number, id: number) => `${page}:${id}`;

function matchesText(c: CommentInfo, needle: string): boolean {
  const has = (text: string) => text.toLocaleLowerCase().includes(needle);
  return has(c.contents) || has(c.author) || c.replies.some((r) => has(r.text) || has(r.author));
}

/** The rows to show: the comments that pass the filters, sorted, with page headings when sorted by page. */
export function listItems(pages: PageComments[], filters: Filters, sort: SortBy): { items: Item[]; comments: number; pages: number } {
  const needle = filters.text.trim().toLocaleLowerCase();
  // A chosen kind or author that no longer exists must not hide everything.
  const present = (chosen: ReadonlySet<string>, of: (c: CommentInfo) => string) =>
    chosen.size > 0 && pages.some((p) => p.comments.some((c) => chosen.has(of(c))));
  const byKind = present(filters.kinds, kindOf);
  const byAuthor = present(filters.authors, (c) => c.author);

  const entries: Entry[] = [];
  const found = new Set<number>();
  for (const { page, comments } of pages) {
    for (const comment of [...comments].sort(byPosition)) {
      if (byKind && !filters.kinds.has(kindOf(comment))) continue;
      if (byAuthor && !filters.authors.has(comment.author)) continue;
      if (needle && !matchesText(comment, needle)) continue;
      entries.push({ key: keyOf(page, comment.id), page, comment });
      found.add(page);
    }
  }
  const counts = { comments: entries.length, pages: found.size };

  if (sort === "page") {
    const items: Item[] = [];
    entries.forEach((e, i) => {
      if (i === 0 || entries[i - 1].page !== e.page) items.push({ key: `page:${e.page}`, page: e.page, comment: null });
      items.push(e);
    });
    return { items, ...counts };
  }
  // Sorting keeps the order by page among equals.
  if (sort === "date") {
    const times = new Map(entries.map((e) => [e, timeOf(e.comment) ?? -Infinity]));
    entries.sort((a, b) => (times.get(b)! > times.get(a)! ? 1 : times.get(b)! < times.get(a)! ? -1 : 0));
  } else {
    const name = sort === "author" ? (c: CommentInfo) => authorName(c.author) : (c: CommentInfo) => kindName(kindOf(c));
    const collator = new Intl.Collator();
    entries.sort((a, b) => collator.compare(name(a.comment), name(b.comment)));
  }
  return { items: entries, ...counts };
}
