// Plain functions about comments, and the printable summary of them all. No
// React here, so that they can be tested on their own.
import type { CommentInfo, PageComments, Rgb } from "./types";

const NAMES: Record<string, string> = {
  Text: "Sticky note",
  FreeText: "Text box",
  Highlight: "Highlight",
  Underline: "Underline",
  Squiggly: "Squiggly underline",
  StrikeOut: "Strikethrough",
  Caret: "Inserted text",
  Ink: "Drawing",
  Square: "Rectangle",
  Circle: "Oval",
  Line: "Line",
  Polygon: "Polygon",
  PolyLine: "Connected lines",
  Stamp: "Stamp",
  FileAttachment: "Attached file",
  Redact: "Redaction mark",
  // By what an annotation is meant as, where that says more than its type.
  FreeTextCallout: "Callout",
  FreeTextTypeWriter: "Typed text",
  PolygonCloud: "Cloud",
  Replace: "Replacement text",
  LineArrow: "Arrow",
  LineDimension: "Distance",
  PolyLineDimension: "Perimeter",
  PolygonDimension: "Area",
};

/** The kind a comment is listed, filtered and sorted as: what it is meant as when that has a name here, else its type. */
export const kindOf = (comment: { type: string; intent?: string | null }): string =>
  comment.intent && Object.hasOwn(NAMES, comment.intent) ? comment.intent : comment.type;

/** What to call a kind of annotation. */
export function kindName(type: string): string {
  if (Object.hasOwn(NAMES, type)) return NAMES[type];
  const words = type.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : "Comment";
}

export const authorName = (author: string) => author || "Unknown author";

export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** Text made safe to put between tags or inside a quoted attribute. */
export function escapeHtml(text: string): string {
  const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return text.replace(/[&<>"']/g, (c) => entities[c]);
}

/** When something was last changed, or made: milliseconds since 1970, or null if the file does not say. */
export function timeOf(item: { created: string | null; modified: string | null }): number | null {
  for (const date of [item.modified, item.created]) {
    const time = date ? Date.parse(date) : NaN;
    if (!Number.isNaN(time)) return time;
  }
  return null;
}

/** The full date and time, or "" if there is none. */
export function formatDate(time: number | null, locale?: string): string {
  if (time === null) return "";
  return new Date(time).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
}

/** A date short enough for a narrow card: how long ago if recent, the day otherwise. */
export function shortDate(time: number | null, now: number, locale?: string): string {
  if (time === null) return "";
  const minutes = Math.floor((now - time) / 60_000);
  // A little ahead is another computer's clock; far ahead gets its date.
  if (minutes > -5 && minutes < 1) return "Just now";
  if (minutes >= 1 && minutes < 60) return `${minutes} min ago`;
  if (minutes >= 60 && minutes < 24 * 60) return `${Math.floor(minutes / 60)} h ago`;
  const date = new Date(time);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString(locale, { day: "numeric", month: "short", year: sameYear ? undefined : "numeric" });
}

/** An annotation's colour as CSS. */
export function cssColor(color: Rgb): string {
  return `rgb(${color.map((c) => Math.round(Math.min(1, Math.max(0, c)) * 255)).join(", ")})`;
}

/** Down the page, then across it: the order the comments of one page are read in. */
export const byPosition = (a: CommentInfo, b: CommentInfo) => a.bounds[1] - b.bounds[1] || a.bounds[0] - b.bounds[0];

const STYLE = `
body { font: 13px/1.45 system-ui, sans-serif; color: #111; background: #fff; max-width: 46em; margin: 2em auto; padding: 0 1em; overflow-wrap: anywhere; }
h1 { font-size: 1.4em; margin: 0 0 .2em; }
h2 { font-size: 1.1em; margin: 1.6em 0 .4em; border-bottom: 1px solid #999; break-after: avoid; }
.comment { margin: 0 0 1em; break-inside: avoid; }
.meta { color: #555; }
.meta strong { color: #111; }
.text { margin: .2em 0 0; white-space: pre-wrap; }
.reply { margin: .5em 0 0 1.5em; padding-left: .8em; border-left: 2px solid #ccc; }
@media print { body { margin: 0; max-width: none; } }
`;

const entry = (className: string, heading: string, author: string, time: number | null, text: string, replies = "") => {
  const meta = [heading && escapeHtml(heading), `<strong>${escapeHtml(authorName(author))}</strong>`, escapeHtml(formatDate(time))];
  const body = text ? `<p class="text">${escapeHtml(text)}</p>` : "";
  return `<div class="${className}"><div class="meta">${meta.filter(Boolean).join(" · ")}</div>${body}${replies}</div>`;
};

/** A page of HTML listing every comment and its replies, for printing or saving. */
export function commentSummary(pages: PageComments[], fileName: string): string {
  const title = escapeHtml(`Comment summary: ${fileName}`);
  const listed = [...pages].filter((p) => p.comments.length).sort((a, b) => a.page - b.page);
  const total = listed.reduce((sum, p) => sum + p.comments.length, 0);
  const sections = listed.map(({ page, comments }) => {
    const items = [...comments].sort(byPosition).map((c) => {
      const replies = c.replies.map((r) => entry("reply", "", r.author, timeOf(r), r.text)).join("\n");
      return entry("comment", kindName(kindOf(c)), c.author, timeOf(c), c.contents, replies);
    });
    return `<h2>Page ${page + 1}</h2>\n${items.join("\n")}`;
  });
  const count = total ? `${plural(total, "comment")} on ${plural(listed.length, "page")}` : "This document has no comments.";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${title}</title>
<style>${STYLE}</style>
</head>
<body>
<h1>${title}</h1>
<p class="meta">${escapeHtml(count)}</p>
${sections.join("\n")}
</body>
</html>
`;
}
