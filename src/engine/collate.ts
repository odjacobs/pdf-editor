/// Putting scanned pages in order by the number printed on each: reading a
/// number from the text found in an area of a page, what still needs an answer
/// from the user, and the new order. No engine state and no drawing.

/** A part of a page as fractions of its box: left, top, right, bottom, from the top-left corner. */
export type PageArea = [number, number, number, number];

/** A number read from a page. Roman numerals number the front matter and are a series of their own. */
export interface PageNumber {
  series: "roman" | "arabic";
  value: number;
  /** The number as it was read, for the user. */
  shown: string;
}

/** The order of two numbers: all roman numbers come before all arabic ones. */
export const compareNumbers = (a: PageNumber, b: PageNumber) =>
  a.series === b.series ? a.value - b.value : a.series === "roman" ? -1 : 1;

/** The area on a page at this position: with facing pages, mirrored left to right on every second page. */
export function areaAt(area: PageArea, index: number, mirror: boolean): PageArea {
  const [left, top, right, bottom] = area;
  return mirror && index % 2 === 1 ? [1 - right, top, 1 - left, bottom] : area;
}

// ---- Reading a number ---------------------------------------------------------

/** Characters that character recognition gives in place of digits. */
const LIKE_DIGITS: Record<string, string> = { l: "1", I: "1", "|": "1", O: "0", o: "0", S: "5", B: "8" };
const MOST_DIGITS = 6;

/** The number a word stands for, when it is mostly digits (at least half) and the rest are look-alikes. */
function numberOf(word: string): number | null {
  if (word.length > MOST_DIGITS || !/^[0-9lI|OoSB]+$/.test(word)) return null;
  const digits = word.replace(/[^0-9]/g, "").length;
  if (!digits || digits * 2 < word.length) return null;
  const value = Number(word.replace(/[^0-9]/g, (c) => LIKE_DIGITS[c]));
  return value >= 1 ? value : null;
}

/** A roman numeral up to 89: what front matter is numbered with. */
const ROMAN = /^(xl|l?x{0,3})(ix|iv|v?i{0,3})$/;

function romanValue(word: string): number | null {
  // A lone "l" is more often a misread 1 than the number 50.
  if (!word || word === "l" || !ROMAN.test(word)) return null;
  const of: Record<string, number> = { i: 1, v: 5, x: 10, l: 50 };
  let value = 0;
  for (let i = 0; i < word.length; i++) value += of[word[i]] < (of[word[i + 1]] ?? 0) ? -of[word[i]] : of[word[i]];
  return value;
}

const arabic = (value: number): PageNumber => ({ series: "arabic", value, shown: String(value) });

/** The words of a text, split at spaces and at the marks that are set around page numbers. */
function wordsOf(text: string): string[] {
  return text
    .split(/[\s,;:()[\]{}<>–—•·*~_=\-]+/)
    .flatMap((word) => {
      const bare = word.replace(/^[.|'"]+|[.'"]+$/g, "").replace(/^(?:page|pg|p)\.(?=.)/i, "$&\u0000");
      // A bar inside a number is a misread 1; otherwise it separates.
      return bare.includes("\u0000") ? bare.split("\u0000") : numberOf(bare) !== null ? [bare] : bare.split(/[|/]/);
    })
    .filter(Boolean);
}

/**
 * The page number in the text read from an area, or null when there is none.
 * The first of these rules that applies:
 * 1. the number after "Page" or "p.";
 * 2. the first number of a pair such as "12 of 340" or "12/340";
 * 3. the last number in the text;
 * 4. with no number, a lower-case roman numeral at the end or the start, or
 *    an upper-case one that is the whole text.
 */
export function pageNumberIn(text: string): PageNumber | null {
  // Dates hold numbers that are not page numbers.
  const clean = text.replace(/\b\d{1,4}([/.-])\d{1,2}\1\d{1,4}\b/g, " ");
  const words = wordsOf(clean);
  const after = words.findIndex((word, i) => i > 0 && /^(page|pg|p)\.?$/i.test(words[i - 1]) && numberOf(word) !== null);
  if (after >= 0) return arabic(numberOf(words[after])!);
  for (const [, first, second] of clean.matchAll(/(?<![\w.])([0-9lI|OoSB]+)(?:\s*\/\s*|\s+of\s+)([0-9lI|OoSB]+)(?![\w/])/gi)) {
    const value = numberOf(first);
    if (value !== null && numberOf(second) !== null) return arabic(value);
  }
  for (let i = words.length - 1; i >= 0; i--) {
    const value = numberOf(words[i]);
    if (value !== null) return arabic(value);
  }
  for (const word of [words.at(-1), words[0]]) {
    const value = word === undefined ? null : romanValue(word);
    if (value !== null) return { series: "roman", value, shown: word! };
  }
  if (words.length === 1 && words[0] === words[0].toUpperCase()) {
    const value = romanValue(words[0].toLowerCase());
    if (value !== null) return { series: "roman", value, shown: words[0] };
  }
  return null;
}

// ---- What is known of each page ----------------------------------------------

/** A page that takes part: what was read from it and what the user decided. */
export interface CollateEntry {
  /** Zero-based position in the document now. */
  page: number;
  found: PageNumber | null;
  /** What the user typed, in place of what was found; null when nothing. */
  typed: string | null;
  /** The user gave or accepted the number. */
  confirmed: boolean;
  /** The user said that the page has no number. */
  unnumbered: boolean;
}

export const readEntry = (page: number, found: PageNumber | null): CollateEntry => ({ page, found, typed: null, confirmed: false, unnumbered: false });

export const numberFor = (entry: CollateEntry): PageNumber | null =>
  entry.unnumbered ? null : entry.typed === null ? entry.found : pageNumberIn(entry.typed);

const keyText = (n: PageNumber) => `${n.series} ${n.value}`;

/** For each page whose number another page also has: all the pages with that number. */
export function duplicates(entries: CollateEntry[]): Map<number, number[]> {
  const byNumber = new Map<string, number[]>();
  for (const entry of entries) {
    const number = numberFor(entry);
    if (!number) continue;
    const key = keyText(number);
    byNumber.set(key, [...(byNumber.get(key) ?? []), entry.page]);
  }
  return new Map([...byNumber.values()].filter((pages) => pages.length > 1).flatMap((pages) => pages.map((page) => [page, pages] as const)));
}

/** The pages the user must still say something about: no number, or a number on more than one page that the user did not accept. */
export function needingAnswer(entries: CollateEntry[]): number[] {
  const twice = duplicates(entries);
  return entries.filter((e) => !e.unnumbered && (!numberFor(e) || (twice.has(e.page) && !e.confirmed))).map((e) => e.page);
}

/** Whether the pages can be put in order: nothing is left to answer and at least two pages have numbers. */
export const canOrder = (entries: CollateEntry[]) => !needingAnswer(entries).length && entries.filter(numberFor).length >= 2;

/** The arabic numbers between the smallest and the largest that no page has, as runs. */
export function missingRuns(numbers: (PageNumber | null)[]): [number, number][] {
  const values = [...new Set(numbers.flatMap((n) => (n?.series === "arabic" ? [n.value] : [])))].sort((a, b) => a - b);
  return values.slice(1).flatMap((value, i): [number, number][] => (value > values[i] + 1 ? [[values[i] + 1, value - 1]] : []));
}

/** Runs as "17, 118–120", with a long list cut short. */
export function formatRuns(runs: [number, number][], most = 8): string {
  const text = runs.slice(0, most).map(([from, to]) => (from === to ? `${from}` : to === from + 1 ? `${from}, ${to}` : `${from}–${to}`));
  return text.join(", ") + (runs.length > most ? ` and ${runs.length - most} more` : "");
}

// ---- The new order -------------------------------------------------------------

/** Where pages with no number go. */
export type Unnumbered = "follow" | "end";

/**
 * The new order of a document's `pageCount` pages: for each place, the page
 * that goes there. The pages of `entries` (in their present order) change
 * places among themselves; all other pages stay. Equal numbers keep their
 * order. With "follow", a page with no number stays behind the nearest earlier
 * page that has one, and those before any such page stay at the front.
 */
export function collateOrder(
  entries: { page: number; key: PageNumber | null }[],
  unnumbered: Unnumbered,
  pageCount = entries.length,
): number[] {
  const front: number[] = [];
  const end: number[] = [];
  /** Each numbered page with the pages that go with it. */
  const groups: { key: PageNumber; pages: number[] }[] = [];
  for (const { page, key } of entries) {
    if (key) groups.push({ key, pages: [page] });
    else if (unnumbered === "end") end.push(page);
    else (groups.at(-1)?.pages ?? front).push(page);
  }
  groups.sort((a, b) => compareNumbers(a.key, b.key));
  const sorted = [...front, ...groups.flatMap((g) => g.pages), ...end];
  const order = Array.from({ length: pageCount }, (_, i) => i);
  [...entries.map((e) => e.page)].sort((a, b) => a - b).forEach((place, i) => (order[place] = sorted[i]));
  return order;
}
