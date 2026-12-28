/// Lengths and areas on a page, in the units of a drawing's scale. Pure
/// arithmetic with nothing from MuPDF, so that the UI can use it while a
/// measurement is being drawn.
import type { MeasureKind, MeasureScale, Point } from "./types";

/** Decimal places to show a value with: two, or enough for two figures of a value under one. */
export function decimalPlaces(value: number): number {
  if (!(value > 0) || value >= 1) return 2;
  return Math.min(6, Math.max(2, 1 - Math.floor(Math.log10(value))));
}

/**
 * The length of the line through `points` (distance, perimeter), or the area
 * of the shape they enclose (area), with the text to show for it, such as
 * "12.5 mm" or "3.2 mm²". A perimeter is the length along the points as
 * given: repeat the first point at the end to close it. The area of a shape
 * whose sides cross is not the area it covers, since parts that go round the
 * other way count against the rest.
 */
export function measure(kind: MeasureKind, points: Point[], scale: MeasureScale): { value: number; label: string } {
  if (!(scale.pointsPerUnit > 0 && Number.isFinite(scale.pointsPerUnit))) throw new Error("The scale must be more than zero");
  let sum = 0;
  if (kind === "area") {
    points.forEach(([x, y], i) => {
      const [nextX, nextY] = points[(i + 1) % points.length];
      sum += x * nextY - nextX * y;
    });
    sum = Math.abs(sum) / 2 / scale.pointsPerUnit ** 2;
  } else {
    for (let i = 1; i < points.length; i++) sum += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
    sum /= scale.pointsPerUnit;
  }
  // Through Number, which drops the zeros at the end.
  const shown = Number(sum.toFixed(decimalPlaces(sum)));
  return { value: sum, label: `${shown} ${scale.unit}${kind === "area" ? "²" : ""}` };
}
