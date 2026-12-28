/// Counting what a comparison found, for the results panel and the report.
/// Nothing of MuPDF, so that the window can use it too.
import type { CompareChange } from "./compare-types";
import type { Rgb } from "./types";

export type CompareCategory = "replaced" | "inserted" | "deleted" | "moved" | "graphics" | "comment" | "field" | "page";

/** The categories in the order they are listed, with the words for them. */
export const CATEGORIES: { id: CompareCategory; label: string }[] = [
  { id: "replaced", label: "Replaced text" },
  { id: "inserted", label: "Inserted text" },
  { id: "deleted", label: "Deleted text" },
  { id: "moved", label: "Moved text" },
  { id: "graphics", label: "Images and drawings" },
  { id: "comment", label: "Comments" },
  { id: "field", label: "Form values" },
  { id: "page", label: "Pages" },
];

/** The colour each category is marked in, on screen and in the report. */
export const MARK_COLORS: Record<CompareCategory, Rgb> = {
  replaced: [1, 0.65, 0],
  inserted: [0.2, 0.75, 0.35],
  deleted: [0.9, 0.15, 0.15],
  moved: [0.6, 0.35, 0.85],
  graphics: [0.1, 0.45, 0.9],
  comment: [0.0, 0.6, 0.65],
  field: [0.55, 0.45, 0.2],
  page: [0.5, 0.5, 0.5],
};

/** Text is told apart by what happened to it; anything else by what it is. */
export const categoryOf = (change: CompareChange): CompareCategory => (change.what === "text" ? (change.kind as CompareCategory) : change.what);

export function countChanges(changes: CompareChange[]): Record<CompareCategory, number> {
  const counts = Object.fromEntries(CATEGORIES.map((c) => [c.id, 0])) as Record<CompareCategory, number>;
  for (const change of changes) counts[categoryOf(change)]++;
  return counts;
}

/** What to call the place of a change: its page in the newer version, or in the older when it is only there. */
export const placeOf = (change: CompareChange): string =>
  change.newPage !== null ? `Page ${change.newPage + 1}` : `Old page ${(change.oldPage ?? 0) + 1}`;

/** The changes gathered by page, in the order they come. */
export function byPage(changes: CompareChange[]): { place: string; changes: CompareChange[] }[] {
  const groups = new Map<string, CompareChange[]>();
  for (const change of changes) {
    const place = placeOf(change);
    const group = groups.get(place);
    if (group) group.push(change);
    else groups.set(place, [change]);
  }
  return Array.from(groups, ([place, list]) => ({ place, changes: list }));
}

const short = (s: string, most = 80) => (s.length > most ? `${s.slice(0, most - 1)}…` : s);

/** One line saying what a change is. */
export function describe(change: CompareChange): string {
  const [was, now] = [short(change.oldText), short(change.newText)];
  if (change.what === "text") {
    if (change.kind === "replaced") return `“${was}” changed to “${now}”`;
    if (change.kind === "inserted") return `Inserted “${now}”`;
    if (change.kind === "deleted") return `Deleted “${was}”`;
    return `Moved “${now}”`;
  }
  if (change.what === "page") {
    if (change.kind === "inserted") return `Page added${now ? `: ${now}` : ""}`;
    if (change.kind === "deleted") return `Page deleted${was ? `: ${was}` : ""}`;
    return `${was} changed to ${now}`;
  }
  const noun = { graphics: "Image or drawing", comment: "Comment", field: "Form field" }[change.what];
  const did = change.kind === "inserted" ? "added" : change.kind === "deleted" ? "deleted" : "changed";
  const detail = change.kind === "changed" && was !== now && (was || now) ? `: “${was}” changed to “${now}”` : now || was ? `: ${now || was}` : "";
  return `${noun} ${did}${change.what === "graphics" ? "" : detail}`;
}
