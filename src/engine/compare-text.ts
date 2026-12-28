/// A page's words, with where each is, as comparing two versions needs them.
import type * as MuPDF from "mupdf";
import type { Point, Quad } from "./types";

/** A word, a number, or a single mark of punctuation. */
export interface Token {
  text: string;
  /** What is compared: the text in a settled form, so that two ways of writing it count as one. */
  key: string;
  /** Whether there is a space between this and the token before. */
  space: boolean;
  /** One quad, or two for a word broken over two lines. */
  parts: { line: number; vertical: boolean; quad: Quad }[];
}

interface Line {
  vertical: boolean;
  chars: string[];
  quads: Quad[];
}

/** Words as written with spaces between them; Chinese and Japanese characters count one by one. */
const TOKEN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[\p{L}\p{N}\p{M}_])+(?:['’.,](?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[\p{L}\p{N}\p{M}_])+)*|\S/gu;
const HYPHEN = /^[-\u{2010}\u{ad}]$/u;

/** The quad around characters `first` to `last` of a line, as selecting them would give. */
function span(vertical: boolean, a: Quad, b: Quad): Quad {
  return vertical ? [a[0], a[1], a[2], a[3], b[4], b[5], b[6], b[7]] : [a[0], a[1], b[2], b[3], a[4], a[5], b[6], b[7]];
}

/** The words of a page in the order the page has them. */
export function pageTokens(page: MuPDF.PDFPage): Token[] {
  const lines: Line[] = [];
  const stext = page.toStructuredText("preserve-whitespace");
  try {
    stext.walk({
      beginLine(_bounds, wmode) {
        lines.push({ vertical: wmode !== 0, chars: [], quads: [] });
      },
      onChar(c, _origin, font, _size, quad) {
        font.destroy();
        const line = lines[lines.length - 1];
        // One entry for each unit of the string, so that places in it are places in the list.
        for (let i = 0; i < c.length; i++) {
          line.chars.push(c[i]);
          line.quads.push(quad);
        }
      },
    });
  } finally {
    stext.destroy();
  }

  const tokens: Token[] = [];
  /** Set when the line before ended in a word and a hyphen. */
  let broken = false;
  lines.forEach((line, n) => {
    const text = line.chars.join("");
    let end = 0;
    let first = true;
    for (const found of text.matchAll(TOKEN)) {
      const at = found.index;
      const word = found[0];
      const part = { line: n, vertical: line.vertical, quad: span(line.vertical, line.quads[at], line.quads[at + word.length - 1]) };
      const space = first || at > end;
      end = at + word.length;
      if (first && broken && /^\p{Ll}/u.test(word)) {
        // The rest of a word broken over the line end.
        const hyphen = tokens.pop()!;
        const start = tokens[tokens.length - 1];
        start.text += word;
        start.parts[start.parts.length - 1].quad = span(line.vertical, start.parts[0].quad, hyphen.parts[0].quad);
        start.parts.push(part);
        start.key = start.text.normalize("NFKC");
      } else if (word !== "\u{ad}") {
        tokens.push({ text: word, key: word.normalize("NFKC"), space, parts: [part] });
      }
      first = false;
    }
    const last = tokens[tokens.length - 1];
    const before = tokens[tokens.length - 2];
    broken = !!last && !!before && HYPHEN.test(last.text) && !last.space && /\p{L}$/u.test(before.text) && last.parts[0].line === n;
  });
  return tokens;
}

/** The text of a run of tokens. */
export const tokenText = (tokens: Token[]) => tokens.map((t, i) => (i && t.space ? " " : "") + t.text).join("");

/** One quad for each line a run of tokens is on. */
export function tokenQuads(tokens: Token[]): Quad[] {
  const out: { line: number; quad: Quad }[] = [];
  for (const token of tokens) {
    for (const part of token.parts) {
      const last = out[out.length - 1];
      if (last && last.line === part.line) last.quad = span(part.vertical, last.quad, part.quad);
      else out.push({ line: part.line, quad: part.quad });
    }
  }
  return out.map((o) => o.quad);
}

/** Where words missing before token `at` would have been. */
export function gapPoint(tokens: Token[], at: number): Point | null {
  const before = tokens[at - 1]?.parts[tokens[at - 1].parts.length - 1].quad;
  if (before) return [before[2], before[3]];
  const after = tokens[at]?.parts[0].quad;
  return after ? [after[0], after[1]] : null;
}
