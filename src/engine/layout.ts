/// Reading a page the way a person does: which lines make a paragraph, what
/// is a heading, a list or a table, and in what order it all reads. A PDF
/// says only where each letter goes, so everything here is judged from
/// positions; Word, Excel and PowerPoint files are made from the result.
import type * as MuPDF from "mupdf";
import { pagePictures } from "./convert";
import type { Block, PageLayout, Paragraph, StyledRun, Table, TableCell } from "./convert-types";
import type { Rect } from "./types";

let mupdf: typeof MuPDF;
export function useMupdf(module: typeof MuPDF): void {
  mupdf = module;
}

type Doc = MuPDF.PDFDocument;
type Matrix = [number, number, number, number, number, number];

// ---- What is read off the page ---------------------------------------------

interface Char {
  c: string;
  x0: number;
  x1: number;
  /** The baseline. */
  y: number;
  size: number;
  font: string;
  bold: boolean;
  italic: boolean;
  color: number;
  link?: string;
}

/** A run of text on one baseline with no wide gap in it. */
interface Line {
  box: Rect;
  y: number;
  /** The size of most of its letters. */
  size: number;
  chars: Char[];
  /** Runs some other way than left to right along the page. */
  odd: boolean;
}

/** A straight line drawn along an axis: at `p` across it, from `a` to `b` along it. */
interface Rule {
  p: number;
  a: number;
  b: number;
}

interface Fill {
  box: Rect;
  color: number;
}

const width = (r: Rect) => r[2] - r[0];
const height = (r: Rect) => r[3] - r[1];
const union = (a: Rect, b: Rect): Rect => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
const unionAll = (boxes: Rect[]): Rect => boxes.reduce(union);
const inside = (inner: Rect, outer: Rect, slack = 1) =>
  inner[0] >= outer[0] - slack && inner[1] >= outer[1] - slack && inner[2] <= outer[2] + slack && inner[3] <= outer[3] + slack;
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[sorted.length >> 1] : 0;
};

const toColor = (color: number[]): number => {
  const byte = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255)));
  if (color.length === 1) return byte(color[0]) * 0x10101;
  if (color.length === 4) {
    const [c, m, y, k] = color;
    return (byte((1 - c) * (1 - k)) << 16) | (byte((1 - m) * (1 - k)) << 8) | byte((1 - y) * (1 - k));
  }
  return color.length >= 3 ? (byte(color[0]) << 16) | (byte(color[1]) << 8) | byte(color[2]) : 0;
};

/** The families the standard fonts and their common stand-ins are known by in Office. */
const FAMILIES: [RegExp, string][] = [
  [/^(helvetica|arial|nimbussans|liberationsans|arimo)/i, "Arial"],
  [/^(times|nimbusroman|liberationserif|tinos)/i, "Times New Roman"],
  [/^(courier|nimbusmono|liberationmono|cousine)/i, "Courier New"],
  [/^symbol/i, "Symbol"],
  [/^(zapfdingbats|dingbats)/i, "Wingdings"],
];

/** A font's family as a word processor names it, from the name it has in the file ("ABCDEF+TimesNewRomanPS-BoldItalicMT"). */
export function familyOf(name: string): string {
  const plain = name.replace(/^[A-Z]{6}\+/, "");
  for (const [pattern, family] of FAMILIES) if (pattern.test(plain.replace(/[\s-]/g, ""))) return family;
  const stem = plain
    .split(/[-,]/)[0]
    .replace(/(PS)?MT$|PS$/, "")
    .replace(/(Bold|Italic|Oblique|Regular|Roman|Medium|Light|Semibold|Demi|Black|Heavy|Book|Condensed|Narrow)+$/g, "");
  // "TimesNewRoman" is three words.
  const spaced = (stem || plain).replace(/([a-z])([A-Z])/g, "$1 $2").trim();
  return spaced || "Arial";
}

/** The page's text, as lines, with where its links lead. */
function readLines(doc: Doc, page: MuPDF.PDFPage): Line[] {
  const links: { box: Rect; to: string }[] = [];
  for (const link of page.getLinks()) {
    try {
      const uri = link.getURI();
      const to = link.isExternal() ? uri : `#${doc.resolveLink(link) + 1}`;
      // Only web and mail addresses are carried into an exported file, as everywhere else in the app: not scripts, files or programs.
      if (link.isExternal() && (!/^(?:https?:\/\/[^/?#]|mailto:.)/i.test(uri) || /\p{Cc}/u.test(uri))) continue;
      if (to && to !== "#0") links.push({ box: link.getBounds() as Rect, to });
    } catch {
      // A link that leads nowhere is left off.
    }
  }
  const lines: Line[] = [];
  let line: Line | null = null;
  const text = page.toStructuredText("preserve-whitespace");
  try {
    text.walk({
      beginLine(box, wmode, direction) {
        const odd = wmode !== 0 || Math.abs(direction[1]) > 0.05 || direction[0] < 0;
        line = { box: [...box] as Rect, y: box[3], size: 0, chars: [], odd };
      },
      onChar(c, origin, font, size, quad, color) {
        if (!line || !(size > 0)) return;
        const name = font.getName();
        const x0 = Math.min(quad[0], quad[4]);
        const x1 = Math.max(quad[2], quad[6]);
        const mid: [number, number] = [(x0 + x1) / 2, (quad[1] + quad[5]) / 2];
        const link = links.find((l) => mid[0] >= l.box[0] && mid[0] <= l.box[2] && mid[1] >= l.box[1] && mid[1] <= l.box[3]);
        line.chars.push({
          c,
          x0,
          x1,
          y: origin[1],
          size,
          font: familyOf(name),
          bold: font.isBold() || /bold|black|heavy|semibold|demi/i.test(name),
          italic: font.isItalic() || /italic|oblique/i.test(name),
          color: toColor(color as number[]),
          link: link?.to,
        });
      },
      endLine() {
        if (!line) return;
        // Spaces at the ends say nothing and would push the line's edges out.
        while (line.chars.length && !line.chars[0].c.trim()) line.chars.shift();
        while (line.chars.length && !line.chars[line.chars.length - 1].c.trim()) line.chars.pop();
        if (line.chars.length) {
          const sizes = new Map<number, number>();
          for (const ch of line.chars) sizes.set(ch.size, (sizes.get(ch.size) ?? 0) + 1);
          line.size = [...sizes].sort((a, b) => b[1] - a[1])[0][0];
          const body = line.chars.filter((ch) => ch.size === line!.size);
          line.y = median(body.map((ch) => ch.y));
          if (!line.odd) {
            line.box[0] = line.chars[0].x0;
            line.box[2] = line.chars[line.chars.length - 1].x1;
          }
          lines.push(line);
        }
        line = null;
      },
    });
  } finally {
    text.destroy();
  }
  return lines;
}

const THIN = 3;

/** The straight lines and filled boxes drawn on the page: what tables are ruled and shaded with. */
function readDrawing(page: MuPDF.PDFPage): { across: Rule[]; down: Rule[]; fills: Fill[] } {
  const across: Rule[] = [];
  const down: Rule[] = [];
  const fills: Fill[] = [];
  const bounds = page.getBounds();
  const list = new mupdf.DisplayList(bounds);
  const identity: Matrix = [1, 0, 0, 1, 0, 0];
  let hidden = 0;
  let seen = 0;
  const MOST = 200_000;
  const segment = (x0: number, y0: number, x1: number, y1: number) => {
    const [dx, dy] = [Math.abs(x1 - x0), Math.abs(y1 - y0)];
    if (dx < 2 && dy < 2) return;
    if (dy <= 0.5) across.push({ p: (y0 + y1) / 2, a: Math.min(x0, x1), b: Math.max(x0, x1) });
    else if (dx <= 0.5) down.push({ p: (x0 + x1) / 2, a: Math.min(y0, y1), b: Math.max(y0, y1) });
  };
  /** The corners a path goes through, one list for each stretch between moves; null where it curves. */
  const corners = (path: MuPDF.Path, m: Matrix): ([number, number][] | null)[] => {
    const subs: ([number, number][] | null)[] = [];
    let current: [number, number][] | null = null;
    let curved = false;
    const at = (x: number, y: number): [number, number] => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];
    const end = () => {
      if (current) subs.push(curved ? null : current);
      current = null;
      curved = false;
    };
    path.walk({
      moveTo(x, y) {
        end();
        current = [at(x, y)];
      },
      lineTo(x, y) {
        (current ??= [at(0, 0)]).push(at(x, y));
        seen++;
      },
      curveTo() {
        curved = true;
      },
      closePath() {
        if (current?.length) current.push(current[0]);
      },
    });
    end();
    return subs;
  };
  const done = (...handed: { destroy(): void }[]) => {
    for (const one of handed) one.destroy();
  };
  try {
    const recorder = new mupdf.DisplayListDevice(list);
    try {
      page.runPageContents(recorder, identity);
      recorder.close();
    } finally {
      recorder.destroy();
    }
    const device = new mupdf.Device({
      strokePath(path, stroke, ctm, colorspace, _color, alpha) {
        const subs = hidden || alpha < 0.05 || seen > MOST ? [] : corners(path, ctm as Matrix);
        done(path, stroke, colorspace);
        for (const points of subs) if (points) for (let i = 1; i < points.length; i++) segment(points[i - 1][0], points[i - 1][1], points[i][0], points[i][1]);
      },
      fillPath(path, _evenOdd, ctm, colorspace, color, alpha) {
        const subs = hidden || alpha < 0.05 || seen > MOST ? [] : corners(path, ctm as Matrix);
        const shade = toColor(color as number[]);
        done(path, colorspace);
        for (const points of subs) {
          if (!points || points.length < 4 || points.length > 5) continue;
          const xs = points.map((p) => p[0]);
          const ys = points.map((p) => p[1]);
          const box: Rect = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
          // A rectangle only: each corner on the box around them all.
          if (!points.every(([x, y]) => (Math.abs(x - box[0]) < 0.3 || Math.abs(x - box[2]) < 0.3) && (Math.abs(y - box[1]) < 0.3 || Math.abs(y - box[3]) < 0.3))) continue;
          // Thin ones are lines drawn as boxes, as many programs draw them.
          if (height(box) <= THIN && width(box) > THIN) segment(box[0], (box[1] + box[3]) / 2, box[2], (box[1] + box[3]) / 2);
          else if (width(box) <= THIN && height(box) > THIN) segment((box[0] + box[2]) / 2, box[1], (box[0] + box[2]) / 2, box[3]);
          else if (width(box) > THIN) fills.push({ box, color: shade });
        }
      },
      fillImageMask(_image, _ctm, colorspace) {
        done(colorspace);
      },
      beginTile() {
        hidden++;
        return 0;
      },
      endTile() {
        hidden--;
      },
      beginMask(_area, _luminosity, colorspace) {
        done(colorspace);
        hidden++;
      },
      endMask() {
        hidden--;
      },
    });
    try {
      list.run(device, identity);
      device.close();
    } finally {
      device.destroy();
    }
  } finally {
    list.destroy();
  }
  return { across: joinRules(across), down: joinRules(down), fills };
}

/** Lines that lie along one another and overlap or nearly meet become one. */
function joinRules(rules: Rule[]): Rule[] {
  const sorted = [...rules].sort((r, s) => r.p - s.p || r.a - s.a);
  const out: Rule[] = [];
  for (const rule of sorted) {
    const last = out.findLast((o) => Math.abs(o.p - rule.p) <= 1.5 && rule.a <= o.b + 2);
    if (last && rule.p - last.p <= 1.5) last.b = Math.max(last.b, rule.b);
    else out.push({ ...rule });
  }
  return out;
}

// ---- Paragraphs ------------------------------------------------------------

const MARKER = /^(?:([•◦▪▫■□●○‣⁃∙·*–—-])|((?:\d{1,3}|[A-Za-z]|[ivxlc]{1,5}|[IVXLC]{1,5})[.)])|(\((?:\d{1,3}|[A-Za-z]|[ivxlc]{1,5})\)))\s+(?=\S)/;

const textOf = (line: Line) => line.chars.map((ch) => ch.c).join("");

/** A line's text as runs of one style each. */
function runsOf(line: Line): StyledRun[] {
  const runs: StyledRun[] = [];
  for (const ch of line.chars) {
    const small = ch.size < line.size * 0.8;
    const shift = small && ch.y < line.y - line.size * 0.15 ? "super" : small && ch.y > line.y + line.size * 0.08 ? "sub" : undefined;
    // A raised mark is set at the size of the text it belongs to; the word processor makes it small itself.
    const size = shift ? line.size : ch.size;
    const last = runs[runs.length - 1];
    const same = last && last.font === ch.font && last.size === size && last.bold === ch.bold && last.italic === ch.italic && last.color === ch.color && last.shift === shift && last.link === ch.link;
    // A space takes the style of what it follows: a different font for the gap alone means nothing.
    if (same || (last && !ch.c.trim() && last.link === ch.link)) last.text += ch.c;
    else runs.push({ text: ch.c, font: ch.font, size, bold: ch.bold, italic: ch.italic, color: ch.color, ...(shift && { shift }), ...(ch.link && { link: ch.link }) });
  }
  return runs;
}

/** Add a line's runs to a paragraph's, with what belongs between the lines. */
function appendLine(runs: StyledRun[], line: Line): void {
  const next = runsOf(line);
  if (!next.length) return;
  const last = runs[runs.length - 1];
  if (last) {
    const end = last.text.at(-1) ?? "";
    const start = next[0].text[0] ?? "";
    const cjk = /[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/;
    if (/[A-Za-zÀ-ÿ]-$/.test(last.text) && /^[a-zà-ÿ]/.test(start)) {
      // A word broken at the end of a line is whole again.
      last.text = last.text.slice(0, -1);
    } else if (end === "\u00ad") {
      last.text = last.text.slice(0, -1);
    } else if (!(cjk.test(end) && cjk.test(start)) && end.trim()) {
      last.text += " ";
    }
  }
  for (const run of next) {
    const before = runs[runs.length - 1];
    const same = before && before.font === run.font && before.size === run.size && before.bold === run.bold && before.italic === run.italic && before.color === run.color && before.shift === run.shift && before.link === run.link;
    if (same) before.text += run.text;
    else runs.push(run);
  }
}

/** The width of the first word of a line, and of a space in its type. */
function firstWord(line: Line): number {
  const space = line.chars.findIndex((ch) => !ch.c.trim());
  const last = line.chars[(space < 0 ? line.chars.length : space) - 1] ?? line.chars[0];
  return last.x1 - line.chars[0].x0;
}

interface Context {
  /** The size of most of the document's text. */
  body: number;
}

/**
 * Make paragraphs of lines that stand in one column, top to bottom. `frame`
 * is the column they stand in: what indents and alignment are measured from.
 */
function paragraphsOf(lines: Line[], frame: Rect, context: Context): Paragraph[] {
  const sorted = [...lines].sort((a, b) => a.y - b.y || a.box[0] - b.box[0]);
  if (!sorted.length) return [];
  const steps = sorted.slice(1).map((line, i) => line.y - sorted[i].y).filter((d) => d > 0);
  const usual = median(steps);
  const left = Math.min(...sorted.map((l) => l.box[0]));
  const right = Math.max(...sorted.map((l) => l.box[2]));
  const groups: Line[][] = [];
  sorted.forEach((line, i) => {
    const before = sorted[i - 1];
    const group = groups[groups.length - 1];
    let starts = !before;
    if (before) {
      const step = line.y - before.y;
      const allBold = (l: Line) => l.chars.every((ch) => ch.bold || !ch.c.trim());
      const space = line.size * 0.28;
      starts =
        line.odd ||
        before.odd ||
        step > Math.max(usual, before.size) * 1.45 ||
        // Lines this far apart are not one paragraph, however evenly they are spaced.
        step > Math.max(line.size, before.size) * 2 ||
        Math.abs(line.size - before.size) > 0.1 * before.size ||
        allBold(line) !== allBold(before) ||
        MARKER.test(textOf(line)) ||
        // The line before stopped short of where this line's first word would have fitted.
        before.box[2] + space + firstWord(line) < right - 1 ||
        // A first line set in from the one before it, which itself was not.
        (line.box[0] > before.box[0] + line.size * 0.8 && Math.abs(before.box[0] - left) < 1 && group.length > 1);
      // Centered lines stop short on both sides, and are still one paragraph.
      if (starts && step <= Math.max(usual, before.size) * 1.45 && Math.abs(line.size - before.size) <= 0.1 * before.size && !MARKER.test(textOf(line))) {
        const centered = (l: Line) => Math.abs((l.box[0] + l.box[2]) / 2 - (left + right) / 2) < 2 && l.box[0] - left > 4;
        if (centered(line) && centered(before) && allBold(line) === allBold(before)) starts = false;
        // So are lines set flush right.
        const flushRight = (l: Line) => Math.abs(l.box[2] - right) < 1.5 && l.box[0] - left > 4;
        if (flushRight(line) && flushRight(before) && allBold(line) === allBold(before)) starts = false;
      }
    }
    if (starts) groups.push([line]);
    else group.push(line);
  });

  const paragraphs: Paragraph[] = [];
  let bottom = frame[1];
  for (const group of groups) {
    const box = unionAll(group.map((l) => l.box));
    const runs: StyledRun[] = [];
    for (const line of group) appendLine(runs, line);
    const first = group[0];
    const size = first.size;
    const frameWidth = Math.max(1, width(frame));
    const lefts = group.map((l) => l.box[0]);
    const rights = group.map((l) => l.box[2]);
    const rest = lefts.slice(1);
    const hanging = rest.length ? Math.min(...rest) : lefts[0];
    const spread = (values: number[]) => (values.length ? Math.max(...values) - Math.min(...values) : 0);
    const middles = group.map((l) => (l.box[0] + l.box[2]) / 2);
    let align: Paragraph["align"] = "left";
    if (group.length > 1) {
      const evenLeft = spread(rest.length > 1 ? rest : lefts) < 1.5;
      const evenRight = spread(rights.slice(0, -1)) < 1.5 && rights.length > 2;
      if (spread(middles) < 2 && spread(lefts) > 3) align = "center";
      else if (spread(rights) < 1.5 && spread(lefts) > 3) align = "right";
      else if (evenLeft && evenRight) align = "justify";
    } else {
      const middle = (frame[0] + frame[2]) / 2;
      const [gapLeft, gapRight] = [box[0] - frame[0], frame[2] - box[2]];
      if (Math.abs((box[0] + box[2]) / 2 - middle) < Math.max(2, frameWidth * 0.01) && gapLeft > frameWidth * 0.08) align = "center";
      else if (gapRight < 2 && gapLeft > frameWidth * 0.3) align = "right";
    }
    const text = runs.map((r) => r.text).join("");
    const marker = MARKER.exec(text);
    const paragraph: Paragraph = {
      kind: "paragraph",
      box,
      runs,
      align,
      indent: align === "left" || align === "justify" ? Math.max(0, hanging - frame[0]) : 0,
      firstLine: align === "left" || align === "justify" ? lefts[0] - hanging : 0,
      before: Math.max(0, box[1] - bottom),
    };
    if (group.length > 1) paragraph.leading = Math.round((median(group.slice(1).map((l, i) => l.y - group[i].y)) / size) * 100) / 100;
    // A heading: larger than the body's type, or as large and bold, and short.
    const words = text.trim().split(/\s+/).length;
    const allBold = runs.every((r) => r.bold || !r.text.trim());
    const ratio = size / context.body;
    if (group.length <= 3 && words <= 25 && !marker && !/[.;,]$/.test(text.trim())) {
      if (ratio >= 1.6) paragraph.heading = 1;
      else if (ratio >= 1.3) paragraph.heading = 2;
      else if (ratio >= 1.12 || (allBold && ratio >= 0.98 && group.length === 1 && words <= 12)) paragraph.heading = 3;
    }
    if (marker && !paragraph.heading) {
      paragraph.marker = marker[0].trim();
      // The marker comes off the text: the word processor writes its own.
      let cut = marker[0].length;
      while (cut > 0 && runs.length) {
        const take = Math.min(cut, runs[0].text.length);
        runs[0].text = runs[0].text.slice(take);
        cut -= take;
        if (!runs[0].text) runs.shift();
      }
      // The text of an item starts after its marker; the marker hangs to the left of it.
      const item = group[0].chars.slice(marker[0].length)[0];
      if (item) {
        const start = Math.min(item.x0, ...rest);
        paragraph.indent = Math.max(0, start - frame[0]);
        paragraph.firstLine = lefts[0] - start;
      }
    }
    if (runs.length) paragraphs.push(paragraph);
    bottom = box[3];
  }
  return paragraphs;
}

// ---- Tables ----------------------------------------------------------------

/** Values that lie within `near` of one another become one value: their mean. */
function clustered(values: number[], near: number): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  const out: number[][] = [];
  for (const v of sorted) {
    const last = out[out.length - 1];
    if (last && v - last[last.length - 1] <= near) last.push(v);
    else out.push([v]);
  }
  return out.map((group) => group.reduce((s, v) => s + v, 0) / group.length);
}

/** Tables drawn with lines both ways: each a grid, with what its lines enclose as its cells. */
function ruledTables(across: Rule[], down: Rule[], fills: Fill[], lines: Line[], context: Context): { table: Table; used: Set<Line> }[] {
  // Lines that cross or touch belong to one grid.
  const rules = [...across.map((r) => ({ ...r, flat: true })), ...down.map((r) => ({ ...r, flat: false }))];
  const group = rules.map((_, i) => i);
  const find = (i: number): number => (group[i] === i ? i : (group[i] = find(group[i])));
  const touch = (h: Rule, v: Rule) => v.p >= h.a - 2 && v.p <= h.b + 2 && h.p >= v.a - 2 && h.p <= v.b + 2;
  rules.forEach((r, i) => {
    rules.forEach((s, j) => {
      if (j <= i || r.flat === s.flat) return;
      if (touch(r.flat ? r : s, r.flat ? s : r)) group[find(i)] = find(j);
    });
  });
  const grids = new Map<number, typeof rules>();
  rules.forEach((r, i) => grids.set(find(i), [...(grids.get(find(i)) ?? []), r]));
  const found: { table: Table; used: Set<Line> }[] = [];
  for (const members of grids.values()) {
    const hs = members.filter((r) => r.flat);
    const vs = members.filter((r) => !r.flat);
    const ys = clustered(hs.map((r) => r.p), 2);
    const xs = clustered(vs.map((r) => r.p), 2);
    if (ys.length < 2 || xs.length < 2 || (ys.length - 1) * (xs.length - 1) < 2) continue;
    const box: Rect = [xs[0], ys[0], xs[xs.length - 1], ys[ys.length - 1]];
    const within = lines.filter((l) => !l.odd && inside(l.box, box, 2));
    if (!within.length) continue;
    const [rowCount, columnCount] = [ys.length - 1, xs.length - 1];
    /** Whether a line is drawn along most of a stretch between two cells. */
    const drawn = (set: Rule[], p: number, a: number, b: number) => {
      let covered = 0;
      for (const r of set) if (Math.abs(r.p - p) <= 2) covered += Math.max(0, Math.min(r.b, b) - Math.max(r.a, a));
      return covered >= (b - a) * 0.6;
    };
    const taken = Array.from({ length: rowCount }, () => new Array<boolean>(columnCount).fill(false));
    const cells: TableCell[] = [];
    const used = new Set<Line>();
    for (let row = 0; row < rowCount; row++) {
      for (let column = 0; column < columnCount; column++) {
        if (taken[row][column]) continue;
        // A cell runs on to the right and down for as long as no line closes it.
        let columnSpan = 1;
        while (column + columnSpan < columnCount && !taken[row][column + columnSpan] && !drawn(vs, xs[column + columnSpan], ys[row], ys[row + 1])) columnSpan++;
        let rowSpan = 1;
        while (row + rowSpan < rowCount && !drawn(hs, ys[row + rowSpan], xs[column], xs[column + columnSpan])) rowSpan++;
        for (let r = row; r < row + rowSpan; r++) for (let c = column; c < column + columnSpan; c++) taken[r][c] = true;
        const cellBox: Rect = [xs[column], ys[row], xs[column + columnSpan], ys[row + rowSpan]];
        const mine = within.filter((l) => {
          const [mx, my] = [(l.box[0] + l.box[2]) / 2, (l.box[1] + l.box[3]) / 2];
          return !used.has(l) && mx >= cellBox[0] && mx <= cellBox[2] && my >= cellBox[1] && my <= cellBox[3];
        });
        for (const l of mine) used.add(l);
        const pad: Rect = [cellBox[0] + 2, cellBox[1], cellBox[2] - 2, cellBox[3]];
        const cell: TableCell = { row, column, rowSpan, columnSpan, paragraphs: paragraphsOf(mine, pad, context).map((p) => ({ ...p, heading: undefined })) };
        const fill = fills.findLast((f) => f.color !== 0xffffff && f.box[0] <= cellBox[0] + 2 && f.box[1] <= cellBox[1] + 2 && f.box[2] >= cellBox[2] - 2 && f.box[3] >= cellBox[3] - 2);
        if (fill) cell.fill = fill.color;
        cells.push(cell);
      }
    }
    found.push({
      table: { kind: "table", box, columns: xs.slice(1).map((x, i) => x - xs[i]), rows: ys.slice(1).map((y, i) => y - ys[i]), cells, ruled: true },
      used,
    });
  }
  return found;
}

/** Lines of text that stand on one baseline, left to right. */
function rowsOf(lines: Line[]): Line[][] {
  const sorted = [...lines].sort((a, b) => a.y - b.y || a.box[0] - b.box[0]);
  const rows: Line[][] = [];
  for (const line of sorted) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(row[0].y - line.y) <= Math.max(row[0].size, line.size) * 0.3) row.push(line);
    else rows.push([line]);
  }
  for (const row of rows) row.sort((a, b) => a.box[0] - b.box[0]);
  return rows;
}

/**
 * Tables set without lines both ways: rows of short pieces of text that line
 * up in columns. Columns of running text line up too, and are told apart by
 * their lines filling the columns' width.
 */
function alignedTables(lines: Line[], context: Context): { table: Table; used: Set<Line> }[] {
  const rows = rowsOf(lines.filter((l) => !l.odd));
  const found: { table: Table; used: Set<Line> }[] = [];
  /** The gaps, left to right, that no piece of text of these rows reaches into. */
  const gapsOf = (group: Line[][]): [number, number][] => {
    const spans = group.flat().map((l) => [l.box[0], l.box[2]] as [number, number]).sort((a, b) => a[0] - b[0]);
    const gaps: [number, number][] = [];
    let reach = spans[0][1];
    for (const [a, b] of spans.slice(1)) {
      if (a - reach >= 7) gaps.push([reach, a]);
      reach = Math.max(reach, b);
    }
    return gaps;
  };
  let i = 0;
  while (i < rows.length) {
    if (rows[i].length < 2) {
      i++;
      continue;
    }
    const group = [rows[i]];
    let j = i + 1;
    while (j < rows.length) {
      const step = rows[j][0].y - group[group.length - 1][0].y;
      if (step > Math.max(rows[j][0].size, group[group.length - 1][0].size) * 2.6) break;
      const gaps = gapsOf([...group, rows[j]]);
      // Every piece of a row of the table has a gap of the table on one side of it at least.
      if (!gaps.length) break;
      // A single piece joins only between rows that have several, and where it fits a column.
      if (rows[j].length < 2 && !(j + 1 < rows.length && rows[j + 1].length >= 2 && gapsOf([...group, rows[j], rows[j + 1]]).length)) break;
      group.push(rows[j]);
      j++;
    }
    const gaps = gapsOf(group);
    const all = group.flat();
    const box = unionAll(all.map((l) => l.box));
    const edges = [box[0], ...gaps.map(([a, b]) => (a + b) / 2), box[2]];
    const columnCount = edges.length - 1;
    const columnOf = (l: Line) => Math.max(0, edges.findLastIndex((e) => (l.box[0] + l.box[2]) / 2 >= e));
    // Running text in columns: most of its lines reach nearly across their column, and there are many words to a line.
    const full = all.filter((l) => {
      const c = Math.min(columnCount - 1, columnOf(l));
      const room = (c + 1 < columnCount ? gaps[c][0] : box[2]) - (c ? gaps[c - 1][1] : box[0]);
      return width(l.box) > room * 0.85 && textOf(l).trim().split(/\s+/).length >= 4;
    });
    const prose = full.length > all.length * 0.5;
    if (group.length >= 2 && columnCount >= 2 && !prose && group.filter((r) => r.length >= 2).length >= 2) {
      const tops = group.map((r) => Math.min(...r.map((l) => l.box[1])));
      const rowEdges = [tops[0], ...tops.slice(1).map((top, r) => (Math.max(...group[r].map((l) => l.box[3])) + top) / 2), box[3]];
      const cells: TableCell[] = [];
      group.forEach((row, r) => {
        for (let c = 0; c < columnCount; c++) {
          const mine = row.filter((l) => Math.min(columnCount - 1, columnOf(l)) === c);
          const frame: Rect = [edges[c], rowEdges[r], edges[c + 1], rowEdges[r + 1]];
          const tight: Rect = [c ? gaps[c - 1][1] : box[0], frame[1], c + 1 < columnCount ? gaps[c][0] : box[2], frame[3]];
          cells.push({ row: r, column: c, rowSpan: 1, columnSpan: 1, paragraphs: paragraphsOf(mine, tight, context).map((p) => ({ ...p, heading: undefined, marker: undefined })) });
        }
      });
      found.push({
        table: { kind: "table", box, columns: edges.slice(1).map((e, c) => e - edges[c]), rows: rowEdges.slice(1).map((e, r) => e - rowEdges[r]), cells, ruled: false },
        used: new Set(all),
      });
      i = j;
    } else {
      i++;
    }
  }
  return found;
}

// ---- Reading order ---------------------------------------------------------

interface Unit {
  box: Rect;
}

/** The units split where a gap runs clear through them, along x or y. */
function split<T extends Unit>(units: T[], axis: 0 | 1, least: number): T[][] {
  const sorted = [...units].sort((a, b) => a.box[axis] - b.box[axis]);
  const parts: T[][] = [];
  let reach = -Infinity;
  for (const unit of sorted) {
    if (unit.box[axis] - reach >= least || !parts.length) parts.push([unit]);
    else parts[parts.length - 1].push(unit);
    reach = Math.max(reach, unit.box[axis + 2]);
  }
  return parts;
}

/**
 * The order the units read in: columns left to right where a gap runs down
 * between them, and bands top to bottom otherwise. Bands one under another
 * that have the same columns are read as one: down the first column, then
 * the next, not across at every break between paragraphs.
 */
function inReadingOrder<T extends Unit>(units: T[], gutter = 6): T[] {
  if (units.length < 2) return units;
  const columns = split(units, 0, gutter);
  if (columns.length > 1) return columns.flatMap((column) => inReadingOrder(column, gutter));
  const bands = split(units, 1, 0.5);
  if (bands.length < 2) return [...units].sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0]);
  const merged: T[][] = [];
  for (const band of bands) {
    const last = merged[merged.length - 1];
    if (last && split(last, 0, gutter).length > 1 && split(band, 0, gutter).length > 1 && split([...last, ...band], 0, gutter).length > 1) last.push(...band);
    else merged.push([...band]);
  }
  if (merged.length === 1) return split(merged[0], 0, gutter).flatMap((column) => inReadingOrder(column, gutter));
  return merged.flatMap((band) => inReadingOrder(band, gutter));
}

// ---- The page --------------------------------------------------------------

/** The size of most of the text on these pages: what headings are judged against. */
export function bodySize(doc: Doc, pages: number[]): number {
  const count = new Map<number, number>();
  for (const index of pages.slice(0, 40)) {
    const page = doc.loadPage(index);
    try {
      for (const line of readLines(doc, page)) {
        const size = Math.round(line.size * 2) / 2;
        count.set(size, (count.get(size) ?? 0) + line.chars.length);
      }
    } finally {
      page.destroy();
    }
  }
  return [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 11;
}

/** What a page holds, in reading order. `body` is the size of the document's ordinary text, when known. */
export function pageLayout(doc: Doc, index: number, body?: number): PageLayout {
  const page = doc.loadPage(index);
  let lines: Line[];
  let drawing: ReturnType<typeof readDrawing>;
  let size: [number, number];
  try {
    const bounds = page.getBounds();
    size = [bounds[2] - bounds[0], bounds[3] - bounds[1]];
    lines = readLines(doc, page);
    drawing = readDrawing(page);
  } finally {
    page.destroy();
  }
  const context: Context = { body: body ?? bodySize(doc, [index]) };
  const pictures = pagePictures(doc, index);

  const tables = ruledTables(drawing.across, drawing.down, drawing.fills, lines, context);
  let free = lines.filter((l) => !tables.some((t) => t.used.has(l)));
  const aligned = alignedTables(free, context);
  tables.push(...aligned);
  free = free.filter((l) => !aligned.some((t) => t.used.has(l)));

  // Lines one under another that overlap sideways stand in one column.
  const group = free.map((_, i) => i);
  const find = (i: number): number => (group[i] === i ? i : (group[i] = find(group[i])));
  const rowOf = new Map<Line, Line[]>();
  for (const row of rowsOf(free)) for (const l of row) rowOf.set(l, row);
  /** Whether a line reaches over several of the lines that stand side by side with another: it spans their columns, and belongs to none. */
  const spans = (wide: Line, other: Line) => rowOf.get(other)!.filter((l) => !l.odd && Math.min(wide.box[2], l.box[2]) - Math.max(wide.box[0], l.box[0]) > 0).length > 1;
  const byTop = free.map((l, i) => ({ l, i })).sort((a, b) => a.l.y - b.l.y);
  byTop.forEach(({ l, i }, n) => {
    for (let m = n + 1; m < byTop.length; m++) {
      const { l: below, i: j } = byTop[m];
      const gap = below.box[1] - l.box[3];
      if (gap > Math.max(l.size, below.size) * 1.6) break;
      if (l.odd || below.odd) continue;
      const overlap = Math.min(l.box[2], below.box[2]) - Math.max(l.box[0], below.box[0]);
      if (overlap <= 0 || below.y - l.y < 1 || spans(l, below) || spans(below, l)) continue;
      // Not across something that stands between them.
      const between: Rect = [Math.max(l.box[0], below.box[0]), l.box[3], Math.min(l.box[2], below.box[2]), below.box[1]];
      if (tables.some((t) => t.table.box[1] < between[3] && t.table.box[3] > between[1] && t.table.box[0] < between[2] && t.table.box[2] > between[0])) continue;
      group[find(i)] = find(j);
    }
  });
  const columns = new Map<number, Line[]>();
  free.forEach((l, i) => columns.set(find(i), [...(columns.get(find(i)) ?? []), l]));

  type Piece = { box: Rect; blocks: Block[] };
  const pieces: Piece[] = [];
  const boxes = [...columns.values()].map((column) => unionAll(column.map((l) => l.box)));
  /**
   * What a column's indents and alignment are measured from. A short piece
   * standing alone (a centred caption, an indented quotation) is measured
   * from the wider text it stands within, unless it has a neighbour beside
   * it there: then they are columns under a heading, each its own measure.
   */
  const measure = (own: Rect): Rect => {
    const within = (inner: Rect, outer: Rect) => outer[0] <= inner[0] + 1 && outer[2] >= inner[2] - 1;
    const wider = boxes.filter((b) => b !== own && within(own, b) && width(b) > width(own) + 6).sort((a, b) => width(b) - width(a))[0];
    if (!wider) return own;
    const beside = boxes.some((b) => b !== own && b !== wider && within(b, wider) && b[1] < own[3] && b[3] > own[1] && (b[0] >= own[2] || b[2] <= own[0]));
    return beside ? own : [wider[0], own[1], wider[2], own[3]];
  };
  [...columns.values()].forEach((column, n) => {
    const box = measure(boxes[n]);
    // Each paragraph is placed on its own, so that a picture or table beside or between them finds its place.
    for (const paragraph of paragraphsOf(column, box, context)) pieces.push({ box: paragraph.box, blocks: [paragraph] });
  });
  for (const { table } of tables) pieces.push({ box: table.box, blocks: [table] });
  for (const picture of pictures) {
    // A picture behind the whole page is its paper, not something on it.
    const whole = width(picture.box) >= size[0] * 0.95 && height(picture.box) >= size[1] * 0.95;
    if (!whole || !lines.length) pieces.push({ box: picture.box, blocks: [picture] });
  }

  // Running heads and page numbers: short lines alone at the very top or bottom.
  const band = size[1] * 0.075;
  const running = (piece: Piece, top: boolean) => {
    const [block] = piece.blocks;
    return block.kind === "paragraph" && height(piece.box) < band && (top ? piece.box[3] <= band : piece.box[1] >= size[1] - band);
  };
  const header = pieces.filter((p) => running(p, true));
  const footer = pieces.filter((p) => running(p, false));
  const main = pieces.filter((p) => !header.includes(p) && !footer.includes(p));
  const ordered = inReadingOrder(main);
  const blocks = ordered.flatMap((p) => p.blocks);

  // Space above each paragraph, now that what stands above it is known.
  let bottom: number | null = null;
  for (const block of blocks) {
    // Higher than where the last block ended is the top of another column: nothing stands above it.
    if (block.kind === "paragraph") block.before = bottom !== null && block.box[1] >= bottom - 1 ? Math.max(0, block.box[1] - bottom) : 0;
    bottom = block.box[3];
  }

  const content = main.length ? unionAll(main.map((p) => p.box)) : ([0, 0, size[0], size[1]] as Rect);
  const sideways = (list: Piece[]) => list.sort((a, b) => a.box[0] - b.box[0]).map((p) => p.blocks[0] as Paragraph);
  return {
    width: size[0],
    height: size[1],
    margins: { left: Math.max(0, content[0]), top: Math.max(0, content[1]), right: Math.max(0, size[0] - content[2]), bottom: Math.max(0, size[1] - content[3]) },
    blocks,
    header: sideways(header),
    footer: sideways(footer),
  };
}
