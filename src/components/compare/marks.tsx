/// The marks over a page where the two versions differ: in the workspace, over
/// the open document, and in the side-by-side view, over both.
import { categoryOf, MARK_COLORS } from "../../engine/compare-summary";
import type { CompareChange } from "../../engine/compare-types";
import type { Quad } from "../../engine/types";
import { cssColor } from "../AnnotationLayer";
import "./compare.css";

export type Side = "old" | "new";

/** Whether a change has something to show on page `page` of the given version. */
export function isOnPage(change: CompareChange, side: Side, page: number): boolean {
  if ((side === "old" ? change.oldPage : change.newPage) !== page) return false;
  if ((side === "old" ? change.oldQuads : change.newQuads).length || (side === "old" ? change.oldAt : change.newAt)) return true;
  // A page added or removed is marked as a whole.
  return change.what === "page" && change.kind !== "changed";
}

/** A quad's corners in drawing order: it lists the lower left before the lower right. */
const points = (q: Quad) => `${q[0]},${q[1]} ${q[2]},${q[3]} ${q[6]},${q[7]} ${q[4]},${q[5]}`;

interface Props {
  /** The changes on this page (see isOnPage). */
  changes: CompareChange[];
  side: Side;
  selected: number | null;
  /** The page's size in points. */
  page: { width: number; height: number };
}

export function CompareMarks({ changes, side, selected, page }: Props) {
  if (!changes.length) return null;
  return (
    <svg className="compare-marks" viewBox={`0 0 ${page.width} ${page.height}`} preserveAspectRatio="none" aria-hidden="true">
      {changes.map((change) => {
        const category = categoryOf(change);
        const color = cssColor(MARK_COLORS[category]);
        const quads = side === "old" ? change.oldQuads : change.newQuads;
        const at = side === "old" ? change.oldAt : change.newAt;
        const boxed = change.what !== "text";
        const whole = change.what === "page" && change.kind !== "changed";
        return (
          <g
            key={change.id}
            className={`compare-mark ${boxed ? "boxed" : "filled"}${selected === change.id ? " selected" : ""}`}
            data-change={change.id}
            data-category={category}
            fill={color}
            stroke={color}
          >
            {quads.map((quad, i) => (
              <polygon key={i} points={points(quad)} />
            ))}
            {!quads.length && at && <path className="compare-caret" d={`M ${at[0] - 4} ${at[1] - 6} L ${at[0]} ${at[1] + 2} L ${at[0] + 4} ${at[1] - 6} Z`} />}
            {whole && <rect className="compare-whole" x={2} y={2} width={page.width - 4} height={page.height - 4} />}
          </g>
        );
      })}
    </svg>
  );
}
