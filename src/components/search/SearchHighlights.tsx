import { memo, useMemo } from "react";
import type { Quad, SearchHit } from "../../engine/types";
import "./search.css";

/** A quad's corners in drawing order: it lists the lower left before the lower right. */
const points = (q: Quad) => `${q[0]},${q[1]} ${q[2]},${q[3]} ${q[6]},${q[7]} ${q[4]},${q[5]}`;

const polygons = (hit: SearchHit, key: number, className?: string) =>
  hit.quads.map((quad, i) => <polygon key={`${key}-${i}`} className={className} points={points(quad)} />);

interface Props {
  hits: SearchHit[];
  /** Which of `hits` is the selected one, or null when none on this page is. */
  activeIndex: number | null;
  /** The page's size in points. */
  page: { width: number; height: number };
}

/** The marks over a page where the search found something. */
export const SearchHighlights = memo(
  function SearchHighlights({ hits, activeIndex, page }: Props) {
    // Kept apart from the active hit, so that moving it does not redo these.
    const all = useMemo(() => hits.map((hit, i) => polygons(hit, i)), [hits]);
    if (!hits.length) return null;
    const active = activeIndex === null ? undefined : hits[activeIndex];
    return (
      <svg
        className="search-highlights"
        viewBox={`0 0 ${page.width} ${page.height}`}
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        {all}
        {active && polygons(active, -1, "search-active")}
      </svg>
    );
  },
  (a, b) =>
    a.hits === b.hits &&
    a.activeIndex === b.activeIndex &&
    a.page.width === b.page.width &&
    a.page.height === b.page.height,
);
