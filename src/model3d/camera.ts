/// The arithmetic between a PDF view of a 3D model and a camera as a
/// renderer wants it. Kept free of three.js so that it can be checked in
/// Node, and so that the engine can work out a first view for a new model.
///
/// PDF's camera space has x to the right, y up and z pointing the way the
/// camera looks; a view's C2W is 12 numbers, the three axes and then the
/// position, in the model's (right-handed) space. three.js cameras look
/// along their own -z, so the third axis changes sign between the two.
import type { ModelProjection, ModelView } from "../engine/model3d-types";
import type { Box3, Matrix4 } from "./scene";

export type Vec3 = [number, number, number];

export const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const length = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
export function normalize(a: Vec3): Vec3 {
  const n = length(a);
  return n > 0 ? scale(a, 1 / n) : [0, 0, 0];
}

/** Where a camera is and which way it faces: three unit axes at right angles. */
export interface Pose {
  position: Vec3;
  right: Vec3;
  up: Vec3;
  /** The way it looks. */
  forward: Vec3;
}

/** A camera at `position` looking at `target`, with `upHint` roughly upwards on the screen. */
export function lookAt(position: Vec3, target: Vec3, upHint: Vec3): Pose {
  const forward = normalize(sub(target, position));
  let right = cross(forward, upHint);
  // Looking straight along the hint: any sideways direction will do.
  if (length(right) < 1e-9) right = cross(forward, Math.abs(forward[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]);
  right = normalize(right);
  return { position, right, up: cross(right, forward), forward };
}

export const poseToC2w = (pose: Pose): number[] => [...pose.right, ...pose.up, ...pose.forward, ...pose.position];

/**
 * The pose a C2W matrix describes. Files are not always careful: the axes
 * are made unit length and square to each other, keeping the direction of
 * view exact, and the handedness three.js needs is restored if the file has
 * it mirrored.
 */
export function poseFromC2w(c2w: number[]): Pose {
  const forward = normalize([c2w[6], c2w[7], c2w[8]]);
  const position: Vec3 = [c2w[9], c2w[10], c2w[11]];
  if (length(forward) === 0) return lookAt(position, add(position, [0, 1, 0]), [0, 0, 1]);
  const upGiven: Vec3 = [c2w[3], c2w[4], c2w[5]];
  let right = cross(forward, upGiven);
  if (length(right) < 1e-9) return lookAt(position, add(position, forward), [0, 0, 1]);
  right = normalize(right);
  return { position, right, up: cross(right, forward), forward };
}

/** The pose as the matrix three.js keeps for a camera (16 numbers in column order): it looks along its own -z. */
export const poseToMatrix = (pose: Pose): Matrix4 => [...pose.right, 0, ...pose.up, 0, ...scale(pose.forward, -1), 0, ...pose.position, 1];

export function poseFromMatrix(m: Matrix4): Pose {
  return poseFromC2w([m[0], m[1], m[2], m[4], m[5], m[6], -m[8], -m[9], -m[10], m[12], m[13], m[14]]);
}

const side = (fit: string, width: number, height: number) => (fit === "W" ? width : fit === "H" ? height : fit === "Max" ? Math.max(width, height) : Math.min(width, height));

/** The angle a perspective view sees from top to bottom, in degrees, in a box `width` by `height`. */
export function verticalFov(projection: Extract<ModelProjection, { kind: "perspective" }>, width: number, height: number): number {
  const fov = Math.min(Math.max(projection.fov, 0.1), 179);
  const across = side(projection.fit, width, height);
  return (2 * Math.atan((Math.tan((fov * Math.PI) / 360) * height) / across) * 180) / Math.PI;
}

/** The height of the model's space an orthographic view shows, in a box `width` by `height` points. */
export function orthographicHeight(projection: Extract<ModelProjection, { kind: "orthographic" }>, width: number, height: number): number {
  const s = projection.scale > 0 ? projection.scale : 1;
  if (projection.fit === "Absolute") return height / s;
  return (1 / s) * (height / side(projection.fit, width, height));
}

/** The angle, in degrees, of the views this app makes: close to what the eye expects of an object held at arm's length. */
export const USUAL_FOV = 30;

/**
 * A view of the whole of a box: from in front, to the right and above, with
 * z upwards as engineering models have it, far enough off that the box's
 * sphere fits the shorter side of the picture.
 */
export function viewOfBox(box: Box3 | null, name = "Default view"): ModelView {
  const min = box?.min ?? [-1, -1, -1];
  const max = box?.max ?? [1, 1, 1];
  const center: Vec3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  const radius = length(sub(max as Vec3, center)) || 1;
  const distance = radius / Math.sin((USUAL_FOV * Math.PI) / 360);
  const from = add(center, scale(normalize([1, -1, 0.7]), distance));
  return {
    name,
    c2w: poseToC2w(lookAt(from, center, [0, 0, 1])),
    orbit: distance,
    projection: { kind: "perspective", fov: USUAL_FOV, fit: "Min" },
  };
}

/**
 * The plane a cross-section's orientation describes, as a unit normal.
 * PDF gives three angles of which one is null: the plane starts out
 * facing along that axis and is turned by the other two, in degrees, about
 * their own axes.
 */
export function sectionNormal(orientation: [number | null, number | null, number | null]): Vec3 {
  const axis = Math.max(0, orientation.indexOf(null));
  let n: Vec3 = [0, 0, 0];
  n[axis] = 1;
  const turn = (v: Vec3, about: number, degrees: number): Vec3 => {
    const a = (degrees * Math.PI) / 180;
    const [c, s] = [Math.cos(a), Math.sin(a)];
    const [i, j] = [(about + 1) % 3, (about + 2) % 3];
    const out: Vec3 = [...v];
    out[i] = c * v[i] - s * v[j];
    out[j] = s * v[i] + c * v[j];
    return out;
  };
  for (let k = 0; k < 3; k++) if (k !== axis && orientation[k]) n = turn(n, k, orientation[k]!);
  return normalize(n);
}

// ---- Moving a camera about ---------------------------------------------------------

/** A vector turned about a unit axis, by an angle in radians (right-handed). */
export function turnAbout(v: Vec3, axis: Vec3, angle: number): Vec3 {
  const [c, s] = [Math.cos(angle), Math.sin(angle)];
  return add(add(scale(v, c), scale(cross(axis, v), s)), scale(axis, dot(axis, v) * (1 - c)));
}

/** The point a camera turns about: `distance` in front of it. */
export const orbitTarget = (pose: Pose, distance: number): Vec3 => add(pose.position, scale(pose.forward, distance));

/**
 * The camera swung about the point `distance` in front of it: `across`
 * radians sideways (dragging right brings the model's left side round) and
 * `over` radians up and down. The point stays in the middle of the view.
 */
export function orbitBy(pose: Pose, distance: number, across: number, over: number): Pose {
  const target = orbitTarget(pose, distance);
  const spin = (v: Vec3) => turnAbout(turnAbout(v, pose.up, -across), turnAbout(pose.right, pose.up, -across), -over);
  const forward = normalize(spin(pose.forward));
  const right = normalize(spin(pose.right));
  return { position: sub(target, scale(forward, distance)), right, up: cross(right, forward), forward };
}

/** The camera slid sideways and up by lengths in the model's units, without turning. */
export const panBy = (pose: Pose, right: number, up: number): Pose => ({ ...pose, position: add(pose.position, add(scale(pose.right, right), scale(pose.up, up))) });

/** The camera moved towards (`factor` under 1) or away from the point it turns about; gives the new pose and distance. */
export function dollyBy(pose: Pose, distance: number, factor: number): { pose: Pose; distance: number } {
  const target = orbitTarget(pose, distance);
  const next = distance * factor;
  return { pose: { ...pose, position: sub(target, scale(pose.forward, next)) }, distance: next };
}

/**
 * A camera looking the way `pose` does, moved so that the whole of a box is
 * in view: its middle in the centre, and its sphere inside the angle
 * `fov` (degrees, across the shorter side). Gives the pose and how far the
 * middle is from it.
 */
export function fitPose(pose: Pose, box: Box3 | null, fov: number): { pose: Pose; distance: number; radius: number } {
  const min = box?.min ?? [-1, -1, -1];
  const max = box?.max ?? [1, 1, 1];
  const center: Vec3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  const radius = length(sub(max as Vec3, center)) || 1;
  const distance = radius / Math.sin((Math.min(Math.max(fov, 1), 170) * Math.PI) / 360);
  return { pose: { ...pose, position: sub(center, scale(pose.forward, distance)) }, distance, radius };
}

/**
 * A cross-section's plane as PDF writes its direction, for a plane facing
 * along one of the axes (0 x, 1 y, 2 z), the other way when `flipped`.
 */
export function sectionOrientation(axis: number, flipped: boolean): [number | null, number | null, number | null] {
  const out: [number | null, number | null, number | null] = [0, 0, 0];
  out[axis] = null;
  // Half a turn about another axis points it the other way.
  if (flipped) out[(axis + 1) % 3] = 180;
  return out;
}
