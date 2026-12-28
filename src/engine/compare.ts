/// Compare: the engine's part of comparing two versions of a document. The
/// other file is held, and the work done a stretch at a time: first every page
/// of both is read, then the pages are lined up, then each pair is compared.
import type * as MuPDF from "mupdf";
import { alignPages, diff, type Hunk } from "./compare-diff";
import { differingRegions, pageNotes, pairNotes, thumbnail } from "./compare-look";
import { writeReport } from "./compare-report";
import { gapPoint, pageLines, pageTokens, tokenize, tokenQuads, tokenText, type Token } from "./compare-text";
import type { CompareApi, CompareChange, CompareOptions, ComparePageRead, ComparePair, CompareResult } from "./compare-types";
import type { EngineContext } from "./context";
import type { Quad, Rect } from "./types";

type Side = "old" | "new";

/**
 * What is kept of a page once it has been read: its words as numbers. Where
 * each is on the page is not kept, but found again for the few pages that
 * turn out to differ. Pages with the same text share all but their look.
 */
interface Words {
  /** A number for each token, the same for the same word in either document. */
  ids: Int32Array;
  /** How many of each there are: a word's number, then its count, over and over. */
  pairs: Int32Array;
}

interface Read extends Words {
  /** Only for pages with next to no words, to tell them apart by their look. */
  look: Uint8Array | null;
}

/** A change and, for text, the words it is made of, to find where words have moved to. */
type Found = CompareChange & { key?: string };

interface Session {
  other: MuPDF.PDFDocument;
  options: CompareOptions;
  words: Map<string, number>;
  /** The words of each text a page has been found to have, so that a text is cut into words only once. */
  texts: Map<string, Words>;
  /** The pages to compare, by side; and what has been read of them, in the same order. */
  pages: Record<Side, number[]>;
  read: Record<Side, Read[]>;
  pairs: ComparePair[] | null;
  compared: number;
  found: Found[];
}

/** Below this many words a page is known by its look as well. */
const FEW_WORDS = 5;
/** Fewer words than this that turn up elsewhere are too common to be called moved. */
const MOVED_WORDS = 4;

const rectQuad = ([x0, y0, x1, y1]: Rect): Quad => [x0, y0, x1, y0, x0, y1, x1, y1];

/**
 * How alike pages are, 0 to 1. Lining up asks about one older page against
 * many newer ones in turn, so the older page's counts are laid out in a
 * table by word number, once, and each newer page only looked up in it.
 */
function likenessOf(vocabulary: number): (a: Read, b: Read) => number {
  const counts = new Int32Array(vocabulary);
  let held: Words | null = null;
  return (a, b) => {
    if (a.look && b.look) {
      let apart = 0;
      let ink = 0;
      for (let i = 0; i < a.look.length; i++) {
        apart += Math.abs(a.look[i] - b.look[i]);
        ink += 510 - a.look[i] - b.look[i];
      }
      const seen = ink ? 1 - apart / ink : 1;
      const same = a.ids.length === b.ids.length && a.ids.every((id, i) => id === b.ids[i]);
      return same ? seen : seen * 0.7;
    }
    const all = a.ids.length + b.ids.length;
    if (!all || a.ids === b.ids) return 1;
    if (held?.ids !== a.ids) {
      if (held) for (let i = 0; i < held.pairs.length; i += 2) counts[held.pairs[i]] = 0;
      held = a;
      for (let i = 0; i < a.pairs.length; i += 2) counts[a.pairs[i]] = a.pairs[i + 1];
    }
    let shared = 0;
    for (let i = 0; i < b.pairs.length; i += 2) shared += Math.min(b.pairs[i + 1], counts[b.pairs[i]]);
    return (2 * shared) / all;
  };
}

export function compareApi(ctx: EngineContext): CompareApi {
  let session: Session | null = null;

  const release = () => {
    session?.other.destroy();
    session = null;
  };

  /** The comparison under way, still about a document of the same length as the one that is open. */
  function current(): Session {
    if (!session) throw new Error("There is no comparison in progress");
    const open = session.options.openIs === "new" ? session.pages.new : session.pages.old;
    // The pages are in order, so the last says it for all. This is asked before every step.
    if (open[open.length - 1] >= ctx.doc().countPages()) throw new Error("The document changed after the comparison started. Compare again.");
    return session;
  }

  const docOf = (s: Session, side: Side) => ((side === "new") === (s.options.openIs === "new") ? ctx.doc() : s.other);

  function begin(other: MuPDF.PDFDocument, options: CompareOptions) {
    const openCount = ctx.doc().countPages();
    const otherCount = other.countPages();
    const choose = (chosen: number[] | undefined, count: number) => (chosen ? ctx.checkIndices(chosen, count) : Array.from({ length: count }, (_, i) => i));
    const open = choose(options.openPages, openCount);
    const theirs = choose(options.otherPages, otherCount);
    session = {
      other,
      options,
      words: new Map(),
      texts: new Map(),
      pages: options.openIs === "new" ? { old: theirs, new: open } : { old: open, new: theirs },
      read: { old: [], new: [] },
      pairs: null,
      compared: 0,
      found: [],
    };
    return { openPageCount: openCount, otherPageCount: otherCount };
  }

  /** A page's words, numbered, from its text as pageLines gives it. */
  function wordsOf(s: Session, text: string): Words {
    let known = s.texts.get(text);
    if (known) return known;
    const tokens = tokenize(text ? text.split("\n") : []);
    const ids = new Int32Array(tokens.length);
    const bag = new Map<number, number>();
    tokens.forEach((token, i) => {
      let id = s.words.get(token.key);
      if (id === undefined) s.words.set(token.key, (id = s.words.size));
      ids[i] = id;
      bag.set(id, (bag.get(id) ?? 0) + 1);
    });
    const pairs = new Int32Array(2 * bag.size);
    let n = 0;
    for (const [id, count] of bag) (pairs[n++] = id), (pairs[n++] = count);
    s.texts.set(text, (known = { ids, pairs }));
    return known;
  }

  function readPage(s: Session, side: Side, index: number): ComparePageRead {
    const d = docOf(s, side);
    let text = "";
    let look: Uint8Array | null = null;
    // A damaged page should not end the comparison of the others.
    try {
      const page = d.loadPage(index);
      try {
        text = pageLines(page);
        if (wordsOf(s, text).ids.length < FEW_WORDS) {
          const { width, height } = ctx.pageSize(d, index);
          look = thumbnail(ctx.mupdf, page, width, height);
        }
      } finally {
        page.destroy();
      }
    } catch {
      look = null;
    }
    return { text, look };
  }

  const take = (s: Session, side: Side, { text, look }: ComparePageRead) => void s.read[side].push({ ...wordsOf(s, text), look });

  /** A page's words with where they are, for marking what differs. None for a page that cannot be read. */
  function tokensOf(s: Session, side: Side, index: number): { tokens: Token[]; ids: Int32Array } {
    let tokens: Token[] = [];
    try {
      const page = docOf(s, side).loadPage(index);
      try {
        tokens = pageTokens(page);
      } finally {
        page.destroy();
      }
    } catch {
      // As for reading.
    }
    const ids = Int32Array.from(tokens, (token) => {
      let id = s.words.get(token.key);
      if (id === undefined) s.words.set(token.key, (id = s.words.size));
      return id;
    });
    return { tokens, ids };
  }

  function lineUp(s: Session) {
    const { old, new: newer } = s.read;
    const likeness = likenessOf(s.words.size);
    s.pairs = alignPages(old.length, newer.length, (i, j) => likeness(old[i], newer[j])).map(({ a, b }) => ({
      old: a === null ? null : s.pages.old[a],
      new: b === null ? null : s.pages.new[b],
    }));
  }

  function add(s: Session, change: Partial<Found> & Pick<Found, "kind" | "what" | "oldPage" | "newPage">) {
    s.found.push({ id: s.found.length, oldQuads: [], newQuads: [], oldAt: null, newAt: null, oldText: "", newText: "", ...change });
  }

  /**
   * Words put in or taken out next to others like them could be said to start
   * in several places ("one. Two" or ". Two one"). Choose the start and end
   * that fall best with sentences and lines.
   */
  function slid(tokens: Token[], ids: Int32Array, start: number, end: number): number {
    let first = 0;
    while (start + first > 0 && ids[start + first - 1] === ids[end + first - 1]) first--;
    const newLine = (i: number) => i <= 0 || i >= tokens.length || tokens[i].parts[0].line !== tokens[i - 1].parts[0].line;
    const endsSentence = (i: number) => i <= 0 || /^[.!?:;\u{3002}]$/u.test(tokens[i - 1].text);
    let best = 0;
    let score = -1;
    for (let shift = first; ; shift++) {
      const [a, b] = [start + shift, end + shift];
      const here = (endsSentence(a) ? 2 : 0) + (endsSentence(b) ? 2 : 0) + (newLine(a) ? 1 : 0) + (newLine(b) ? 1 : 0);
      // Of equals, the one nearest where it was found.
      if (here > score || (here === score && Math.abs(shift) < Math.abs(best))) (best = shift), (score = here);
      if (b >= tokens.length || ids[a] !== ids[b]) break;
    }
    return best;
  }

  function compareText(s: Session, oldPage: number, newPage: number, before: Read, after: Read) {
    // Nearly every page of two versions says the same, and needs no more looking at.
    if (before.ids === after.ids || (before.ids.length === after.ids.length && before.ids.every((id, i) => id === after.ids[i]))) return;
    const a = tokensOf(s, "old", oldPage);
    const b = tokensOf(s, "new", newPage);
    const hunks: Hunk[] = [];
    // Two rewritings with a single word between them that happens to match are one.
    for (const hunk of diff(a.ids, b.ids)) {
      const last = hunks[hunks.length - 1];
      const both = (h: Hunk) => h.aEnd > h.aStart && h.bEnd > h.bStart;
      if (last && hunk.aStart - last.aEnd <= 1 && both(last) && both(hunk)) {
        last.aEnd = hunk.aEnd;
        last.bEnd = hunk.bEnd;
      } else hunks.push({ ...hunk });
    }
    for (const hunk of hunks) {
      let { aStart, aEnd, bStart, bEnd } = hunk;
      if (aStart === aEnd) {
        const shift = slid(b.tokens, b.ids, bStart, bEnd);
        [aStart, aEnd, bStart, bEnd] = [aStart + shift, aEnd + shift, bStart + shift, bEnd + shift];
      } else if (bStart === bEnd) {
        const shift = slid(a.tokens, a.ids, aStart, aEnd);
        [aStart, aEnd, bStart, bEnd] = [aStart + shift, aEnd + shift, bStart + shift, bEnd + shift];
      }
      const was = a.tokens.slice(aStart, aEnd);
      const now = b.tokens.slice(bStart, bEnd);
      const run = was.length ? (now.length ? null : was) : now;
      add(s, {
        kind: !was.length ? "inserted" : !now.length ? "deleted" : "replaced",
        what: "text",
        oldPage,
        newPage,
        oldText: tokenText(was),
        newText: tokenText(now),
        oldQuads: tokenQuads(was),
        newQuads: tokenQuads(now),
        oldAt: was.length ? null : gapPoint(a.tokens, aStart),
        newAt: now.length ? null : gapPoint(b.tokens, bStart),
        key: run && run.length >= MOVED_WORDS ? run.map((t) => t.key).join(" ") : undefined,
      });
    }
  }

  function compareLook(s: Session, oldPage: number, newPage: number) {
    const [a, b] = [docOf(s, "old"), docOf(s, "new")];
    const at = { oldPage, newPage };
    const [p, q] = [ctx.pageSize(a, oldPage), ctx.pageSize(b, newPage)];
    const turn = (d: MuPDF.PDFDocument, i: number) => {
      const value = d.findPage(i).getInheritable("Rotate");
      return value.isNumber() ? ((value.asNumber() % 360) + 360) % 360 : 0;
    };
    const sized = Math.abs(p.width - q.width) <= 1 && Math.abs(p.height - q.height) <= 1;
    const [r, t] = [turn(a, oldPage), turn(b, newPage)];
    if (!sized || r !== t) {
      const say = (size: { width: number; height: number }, turned: number) => `${Math.round(size.width)} × ${Math.round(size.height)} pt${r !== t ? `, rotated ${turned}°` : ""}`;
      add(s, { ...at, kind: "changed", what: "page", oldText: say(p, r), newText: say(q, t) });
    } else {
      const first = a.loadPage(oldPage);
      const second = b.loadPage(newPage);
      try {
        for (const region of differingRegions(ctx.mupdf, first, second, p.width, p.height)) {
          add(s, {
            ...at,
            kind: !region.old ? "inserted" : !region.new ? "deleted" : "changed",
            what: "graphics",
            oldQuads: [rectQuad(region.rect)],
            newQuads: [rectQuad(region.rect)],
          });
        }
      } finally {
        first.destroy();
        second.destroy();
      }
    }
    const before = pageNotes(a, oldPage);
    const after = pageNotes(b, newPage);
    for (const what of ["comment", "field"] as const) {
      const list = what === "comment" ? "comments" : "fields";
      for (const pair of pairNotes(before[list], after[list])) {
        const say = (note: (typeof pair)["old"]) => (!note ? "" : what === "field" ? `${note.name}: ${note.text || "empty"}` : note.text || note.subtype);
        add(s, {
          ...at,
          kind: !pair.old ? "inserted" : !pair.new ? "deleted" : "changed",
          what,
          oldText: say(pair.old),
          newText: say(pair.new),
          oldQuads: pair.old ? [rectQuad(pair.old.rect)] : [],
          newQuads: pair.new ? [rectQuad(pair.new.rect)] : [],
        });
      }
    }
  }

  function comparePair(s: Session, pair: ComparePair) {
    // The pages of each side are in order, so a page's place among them is quickly found.
    const read = (side: Side, page: number) => {
      const pages = s.pages[side];
      let [low, high] = [0, pages.length - 1];
      while (low < high) {
        const middle = (low + high) >> 1;
        if (pages[middle] < page) low = middle + 1;
        else high = middle;
      }
      return s.read[side][low];
    };
    if (pair.old === null || pair.new === null) {
      const side: Side = pair.old === null ? "new" : "old";
      const words = tokenText(tokensOf(s, side, pair[side]!).tokens.slice(0, 12));
      add(s, {
        kind: side === "new" ? "inserted" : "deleted",
        what: "page",
        oldPage: pair.old,
        newPage: pair.new,
        [side === "new" ? "newText" : "oldText"]: words,
      });
      return;
    }
    compareText(s, pair.old, pair.new, read("old", pair.old), read("new", pair.new));
    if (s.options.content === "all") {
      try {
        compareLook(s, pair.old, pair.new);
      } catch {
        // As for reading: the text of this page is compared, and the others go on.
      }
    }
  }

  /** The changes, with words taken out in one place and put in at another told as moved. */
  function settled(found: Found[]): CompareChange[] {
    const removed = new Map<string, Found[]>();
    for (const change of found) {
      if (change.key === undefined || change.kind !== "deleted") continue;
      const list = removed.get(change.key);
      if (list) list.push(change);
      else removed.set(change.key, [change]);
    }
    /** By the id of the insertion, the deletion it is the other end of. */
    const moved = new Map<number, Found>();
    const gone = new Set<number>();
    for (const change of found) {
      if (change.key === undefined || change.kind !== "inserted") continue;
      const from = removed.get(change.key)?.shift();
      if (!from) continue;
      moved.set(change.id, from);
      gone.add(from.id);
    }
    return found
      .filter((change) => !gone.has(change.id))
      .map(({ key: _, ...change }): CompareChange => {
        const from = moved.get(change.id);
        if (!from) return change;
        return { ...change, kind: "moved", oldPage: from.oldPage, oldQuads: from.oldQuads, oldText: from.oldText, oldAt: null, newAt: null };
      });
  }

  function result(s: Session): CompareResult {
    const pairs = s.pairs ?? [];
    return { options: s.options, pairs, changes: settled(s.found), compared: s.compared, complete: !!s.pairs && s.compared === pairs.length };
  }

  return {
    compareStart(bytes, options, password) {
      ctx.checkAllowed("copy");
      const other = ctx.openOther(bytes, password);
      try {
        if (!other.hasPermission("copy")) throw new Error("The other file has protection. You cannot copy its content. The program cannot compare it.");
        // The last comparison is let go only once the new one is set up.
        const before = session?.other;
        const started = begin(other, options);
        before?.destroy();
        return started;
      } catch (err) {
        other.destroy();
        throw err;
      }
    },

    compareRestart(options) {
      ctx.checkAllowed("copy");
      if (!session) throw new Error("There is no comparison in progress");
      return begin(session.other, options);
    },

    compareRead(side, from, count) {
      const s = current();
      return s.pages[side].slice(from, from + count).map((index) => readPage(s, side, index));
    },

    compareTake(side, reads) {
      const s = current();
      if (s.read[side].length || reads.length !== s.pages[side].length) throw new Error("The page data does not agree with the comparison");
      for (const read of reads) take(s, side, read);
    },

    compareStep(count) {
      const s = current();
      for (let n = 0; n < count; n++) {
        const side = (["old", "new"] as const).find((k) => s.read[k].length < s.pages[k].length);
        if (side) take(s, side, readPage(s, side, s.pages[side][s.read[side].length]));
        else if (!s.pairs) lineUp(s);
        else if (s.compared < s.pairs.length) comparePair(s, s.pairs[s.compared++]);
        else break;
      }
      const reading = s.pages.old.length + s.pages.new.length;
      const total = reading + (s.pairs?.length ?? Math.max(s.pages.old.length, s.pages.new.length));
      const done = s.read.old.length + s.read.new.length + s.compared;
      return { done, total, finished: !!s.pairs && s.compared === s.pairs.length, changes: s.found.length };
    },

    compareResult: () => result(current()),

    comparePicture(of, page, scale) {
      if (of === "other" && !session) throw new Error("There is no comparison in progress");
      const d = of === "open" ? ctx.doc() : session!.other;
      const { width, height } = ctx.pageSize(d, ctx.checkIndices([page], d.countPages())[0]);
      const [w, h] = [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
      const loaded = d.loadPage(page);
      const pixmap = new ctx.mupdf.Pixmap(ctx.mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], true);
      pixmap.clear(255);
      const device = new ctx.mupdf.DrawDevice([w / width, 0, 0, h / height, 0, 0], pixmap);
      try {
        loaded.run(device, [1, 0, 0, 1, 0, 0]);
        device.close();
        return { width: w, height: h, pixels: new Uint8ClampedArray(pixmap.getPixels()).buffer };
      } finally {
        device.destroy();
        pixmap.destroy();
        loaded.destroy();
      }
    },

    compareReport(names) {
      ctx.checkAllowed("copy");
      const s = current();
      // A copy, so that nothing done in copying pages touches the open document.
      const open = ctx.copy();
      try {
        const openIsNew = s.options.openIs === "new";
        const report = writeReport(ctx.mupdf, {
          old: openIsNew ? s.other : open,
          new: openIsNew ? open : s.other,
          names: openIsNew ? { old: names.other, new: names.open } : { old: names.open, new: names.other },
          result: result(s),
        });
        try {
          return ctx.toBytes(report.saveToBuffer("compress=yes"));
        } finally {
          report.destroy();
        }
      } finally {
        open.destroy();
      }
    },

    compareRelease: release,
  };
}
