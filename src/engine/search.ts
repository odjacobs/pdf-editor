import type * as MuPDF from "mupdf";
import type { Quad } from "./types";

/** How to match; both are off unless asked for. */
export interface SearchOptions {
  matchCase?: boolean;
  /** The hit must not have a letter or digit running on from either end. */
  wholeWord?: boolean;
}

/** One place the query was found. */
export interface SearchHit {
  /** One quad per line the hit spans, in page space (see types.ts). */
  quads: Quad[];
  /** Up to about 40 characters of the page's text ahead of the hit, whitespace collapsed. */
  before: string;
  /** The text as the page has it, with whitespace collapsed. */
  match: string;
  /** As `before`, for the text following the hit. */
  after: string;
}

/** The hits on one page, in reading order. */
export interface PageHits {
  page: number;
  hits: SearchHit[];
}

const CONTEXT = 40;
/** Stands in the searched text for a hyphen that ends a line, which may or may not be part of the word. */
const BREAK = "\x01";
const WORD = `[\\p{L}\\p{N}\\p{M}_${BREAK}]`;
const HYPHEN = /^[-\u{2010}\u{ad}]$/u;
const LETTER = /^[\p{L}\p{N}\p{M}]$/u;
/** Scripts written without spaces between words, so a wrapped line adds none. */
const UNSPACED = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u{3000}-\u{303f}\u{ff00}-\u{ff60}]$/u;
const SPACE = /^\s$/;

interface Line {
  vertical: boolean;
  chars: string[];
  quads: Quad[];
}

/** A page's text as one string, with where each of its characters came from. */
interface PageText {
  text: string;
  /** For each character of `text`: its line, or -1 for one added between lines. */
  line: number[];
  /** For each character of `text`: its place in that line. */
  at: number[];
  lines: Line[];
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\\/]/g, "\\$&");

/** The query without soft hyphens and with each run of whitespace as one space. */
const tidy = (query: string) => query.normalize("NFC").replace(/\u{ad}/gu, "").replace(/\s+/g, " ").trim();

/** Text without the spaces and hyphens that line breaks add or take away. */
const strip = (s: string) => s.replace(/[\s\u{ad}\u{2010}-]+/gu, "");

/**
 * The expressions for a query: `exact` finds the hits in a page's text, and
 * `rough` cheaply rules out pages that cannot have any.
 */
function compile(query: string, options: SearchOptions) {
  const chars = [...query];
  const flags = options.matchCase ? "u" : "iu";
  let pattern = chars
    .map((c) => (c === "-" || c === "\u{2010}" ? `(?:${c}|${BREAK})` : escape(c)))
    // A word broken over two lines has a BREAK between two of its letters.
    .join(`${BREAK}?`);
  if (options.wholeWord) {
    const word = new RegExp(`^${WORD}$`, "u");
    if (word.test(chars[0])) pattern = `(?<!${WORD})` + pattern;
    if (word.test(chars[chars.length - 1])) pattern += `(?!${WORD})`;
  }
  const bare = strip(query);
  return { exact: new RegExp(pattern, "g" + flags), rough: bare ? new RegExp(escape(bare), flags) : null };
}

/** The page's blocks of lines. */
function readBlocks(stext: MuPDF.StructuredText): Line[][] {
  const blocks: Line[][] = [];
  let block: Line[] = [];
  let line: Line | null = null;
  stext.walk({
    beginTextBlock() {
      blocks.push((block = []));
    },
    beginLine(_bounds, wmode) {
      block.push((line = { vertical: wmode !== 0, chars: [], quads: [] }));
    },
    onChar(c, _origin, font, _size, quad) {
      // Each character comes with its own reference to the font, which would
      // otherwise be held until the garbage collector gets to it.
      font.destroy();
      line!.chars.push(c);
      line!.quads.push(quad);
    },
  });
  return blocks;
}

/**
 * Whether line `b` reads on from line `a`: it is set the same way, about a
 * line further down, and the two share some of their width. MuPDF's blocks
 * usually say this, but on some pages (rotated ones, for one) it gives each
 * line of a paragraph a block of its own.
 */
function follows(a: Line, b: Line): boolean {
  const [p, q] = [a.quads[0], b.quads[0]];
  const height = Math.hypot(p[4] - p[0], p[5] - p[1]);
  if (!height || a.vertical !== b.vertical) return false;
  // Unit vectors along line `a` and down from it.
  const down = [(p[4] - p[0]) / height, (p[5] - p[1]) / height];
  const along = [down[1], -down[0]];
  const place = (line: Line, corner: 0 | 2, axis: number[]) => {
    const quad = line.quads[corner ? line.quads.length - 1 : 0];
    return (quad[corner] - p[0]) * axis[0] + (quad[corner + 1] - p[1]) * axis[1];
  };
  const drop = place(b, 0, down);
  const tilted = Math.abs((q[4] - q[0]) * along[0] + (q[5] - q[1]) * along[1]) > 0.1 * height;
  return (
    !tilted && drop > 0.5 * height && drop < 1.6 * height &&
    place(b, 0, along) < place(a, 2, along) && place(b, 2, along) > place(a, 0, along)
  );
}

/**
 * Join a page's lines into the string that is searched. The lines of a
 * paragraph run on, so a phrase may wrap; paragraphs are kept apart by a
 * newline, which nothing in a query matches.
 */
function assemble(blocks: Line[][]): PageText {
  const out: PageText = { text: "", line: [], at: [], lines: [] };
  const parts: string[] = [];
  let last = "\n";
  const add = (c: string, line: number, at: number) => {
    parts.push(c);
    out.line.push(line);
    out.at.push(at);
    last = c;
  };
  const firstOf = (line: Line | undefined) => line?.chars.find((c) => !SPACE.test(c)) ?? "";
  // The lines that have something on them, and whether each reads on from the one before.
  const joins: boolean[] = [];
  for (const block of blocks) {
    let inBlock = false;
    for (const line of block) {
      if (!firstOf(line)) continue;
      const before = out.lines[out.lines.length - 1];
      joins.push(before !== undefined && (inBlock || follows(before, line)));
      out.lines.push(line);
      inBlock = true;
    }
  }
  out.lines.forEach((line, index) => {
    const first = firstOf(line);
    if (index && !joins[index]) add("\n", -1, -1);
    else if (index && last !== " " && last !== BREAK && !(UNSPACED.test(last) && UNSPACED.test(first))) {
      add(" ", -1, -1);
    }
    let end = line.chars.length;
    while (end && SPACE.test(line.chars[end - 1])) end--;
    for (let i = 0; i < end; i++) {
      const c = line.chars[i];
      if (SPACE.test(c)) {
        if (last !== " " && last !== "\n") add(" ", index, i);
      } else if (
        i === end - 1 &&
        HYPHEN.test(c) &&
        LETTER.test(line.chars[i - 1] ?? "") &&
        joins[index + 1] &&
        LETTER.test(firstOf(out.lines[index + 1]))
      ) {
        add(BREAK, index, i);
      } else if (c !== "\u{ad}") {
        // (A soft hyphen elsewhere is not seen on the page.)
        add(c, index, i);
      }
    }
  });
  out.text = parts.join("");
  return out;
}

/** The quad around characters `first` to `last` of a line, as selecting them would give. */
function span(line: Line, first: number, last: number): Quad {
  const a = line.quads[first];
  const b = line.quads[last];
  return line.vertical
    ? [a[0], a[1], a[2], a[3], b[4], b[5], b[6], b[7]]
    : [a[0], a[1], b[2], b[3], a[4], a[5], b[6], b[7]];
}

/** Text for showing in a list: line-end hyphens restored, no line breaks. */
const shown = (s: string) => s.replaceAll(BREAK, "-").replace(/\s+/g, " ");

function findHits(page: PageText, exact: RegExp): SearchHit[] {
  const { text } = page;
  return Array.from(text.matchAll(exact), (found) => {
    const start = found.index;
    const end = start + found[0].length;
    const quads: Quad[] = [];
    let line = -1;
    let first = 0;
    let last = 0;
    for (let i = start; i < end; i++) {
      if (page.line[i] < 0) continue;
      if (page.line[i] !== line) {
        if (line >= 0) quads.push(span(page.lines[line], first, last));
        line = page.line[i];
        first = page.at[i];
      }
      last = page.at[i];
    }
    if (line >= 0) quads.push(span(page.lines[line], first, last));
    return {
      quads,
      before: shown(text.slice(Math.max(0, start - CONTEXT), start)).trimStart(),
      match: shown(found[0]),
      after: shown(text.slice(end, end + CONTEXT)).trimEnd(),
    };
  });
}

function searchPage(doc: MuPDF.PDFDocument, index: number, { exact, rough }: ReturnType<typeof compile>): SearchHit[] {
  const page = doc.loadPage(index);
  try {
    // The same extraction as selectText, so that quads agree with it.
    const stext = page.toStructuredText("preserve-whitespace");
    try {
      // Getting the plain text is far quicker than walking every character.
      if (rough && !rough.test(strip(stext.asText()))) return [];
      return findHits(assemble(readBlocks(stext)), exact);
    } finally {
      stext.destroy();
    }
  } finally {
    page.destroy();
  }
}

/**
 * Search pages `from` to `from + count - 1` (those of them the document has)
 * and return the pages with hits, in order. Matching ignores case unless
 * asked not to; whitespace in the query matches any run of it, including a
 * line break within a paragraph; and a word hyphenated at a line end matches
 * with or without its hyphen. A page that cannot be read is skipped. Call it
 * with a few pages at a time to show results as they come.
 */
export function searchPages(
  doc: MuPDF.PDFDocument,
  query: string,
  options: SearchOptions,
  from: number,
  count: number,
): PageHits[] {
  const wanted = tidy(query);
  if (!wanted) return [];
  const expressions = compile(wanted, options);
  const results: PageHits[] = [];
  const end = Math.min(from + count, doc.countPages());
  for (let index = Math.max(from, 0); index < end; index++) {
    try {
      const hits = searchPage(doc, index, expressions);
      if (hits.length) results.push({ page: index, hits });
    } catch {
      // A damaged page should not end the search of the others.
    }
  }
  return results;
}
