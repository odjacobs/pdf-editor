/**
 * Where things are in the bookmark tree, and where an edit leaves them. Pure
 * arithmetic on paths, in the terms of the calls that edit bookmarks.
 */
import type { BookmarkPath } from "../../engine/edit-types";

/** Anything shaped like the outline: only the children matter here. */
export interface Branch {
  children: readonly Branch[];
}

/**
 * Where a bookmark is to go. `toParent` is a path in the tree as it is before
 * the move ([] for the top level); `index` is the place the bookmark has among
 * that parent's children once it has moved.
 */
export interface Place {
  toParent: BookmarkPath;
  index: number;
}

/** Where a dragged bookmark is dropped on another: "first" is as its first child, "into" as its last. */
export type DropWhere = "before" | "after" | "into" | "first";

export const samePath = (a: BookmarkPath, b: BookmarkPath) => a.length === b.length && a.every((v, i) => v === b[i]);

/** Whether `path` is `ancestor` itself or lies under it. */
export const isWithin = (path: BookmarkPath, ancestor: BookmarkPath) =>
  path.length >= ancestor.length && ancestor.every((v, i) => v === path[i]);

export function childrenAt<T extends { children: readonly T[] }>(tree: readonly T[], parent: BookmarkPath): readonly T[] {
  let nodes = tree;
  for (const i of parent) nodes = nodes[i]?.children ?? [];
  return nodes;
}

export const nodeAt = <T extends { children: readonly T[] }>(tree: readonly T[], path: BookmarkPath): T | undefined =>
  path.length ? childrenAt(tree, path.slice(0, -1))[path[path.length - 1]] : undefined;

const parentOf = (path: BookmarkPath) => path.slice(0, -1);
const placeOf = (path: BookmarkPath) => path[path.length - 1];

/** Where a new bookmark goes: just after `active` at its level, or first at the top when there is none. */
export const addPlace = (active: BookmarkPath | null): Place =>
  active?.length ? { toParent: parentOf(active), index: placeOf(active) + 1 } : { toParent: [], index: 0 };

/** One place earlier among its siblings; null when it is the first. */
export const moveUp = (path: BookmarkPath): Place | null =>
  placeOf(path) > 0 ? { toParent: parentOf(path), index: placeOf(path) - 1 } : null;

/** One place later among its siblings; null when it is the last. */
export function moveDown<T extends { children: readonly T[] }>(tree: readonly T[], path: BookmarkPath): Place | null {
  const toParent = parentOf(path);
  return placeOf(path) < childrenAt(tree, toParent).length - 1 ? { toParent, index: placeOf(path) + 1 } : null;
}

/** The last child of the sibling before it; null for a first child, which has none. */
export function indent<T extends { children: readonly T[] }>(tree: readonly T[], path: BookmarkPath): Place | null {
  if (placeOf(path) <= 0) return null;
  const toParent = [...parentOf(path), placeOf(path) - 1];
  return { toParent, index: childrenAt(tree, toParent).length };
}

/** Just after its parent, at the parent's level; null at the top level. */
export function outdent(path: BookmarkPath): Place | null {
  if (path.length < 2) return null;
  const parent = parentOf(path);
  return { toParent: parentOf(parent), index: placeOf(parent) + 1 };
}

/**
 * Where dropping the bookmark at `from` on the one at `over` leads. Null when
 * it cannot go there (onto itself or under itself) or would not move.
 */
export function dropPlace<T extends { children: readonly T[] }>(
  tree: readonly T[],
  from: BookmarkPath,
  over: BookmarkPath,
  where: DropWhere,
): Place | null {
  if (isWithin(over, from)) return null;
  const inside = where === "into" || where === "first";
  const toParent = inside ? over : parentOf(over);
  const sameParent = samePath(toParent, parentOf(from));
  // Places are counted with the moved bookmark taken out.
  const count = childrenAt(tree, toParent).length - (sameParent ? 1 : 0);
  let index: number;
  if (where === "first") index = 0;
  else if (where === "into") index = count;
  else {
    const at = placeOf(over) - (sameParent && placeOf(from) < placeOf(over) ? 1 : 0);
    index = where === "before" ? at : at + 1;
  }
  return sameParent && index === placeOf(from) ? null : { toParent, index };
}

/** What `path` becomes when the bookmark at `removed` is taken out; null for it and all under it. */
export function pathAfterDelete(path: BookmarkPath, removed: BookmarkPath): BookmarkPath | null {
  if (isWithin(path, removed)) return null;
  const level = removed.length - 1;
  const later = path.length > level && isWithin(path, parentOf(removed)) && path[level] > removed[level];
  return later ? path.map((v, i) => (i === level ? v - 1 : v)) : path;
}

/** What `path` becomes when a bookmark is put in at `added`. */
export function pathAfterInsert(path: BookmarkPath, added: BookmarkPath): BookmarkPath {
  const level = added.length - 1;
  const moves = path.length > level && isWithin(path, parentOf(added)) && path[level] >= added[level];
  return moves ? path.map((v, i) => (i === level ? v + 1 : v)) : path;
}

/** What any path becomes when the bookmark at `from`, with all under it, moves to `place`. */
export function pathAfterMove(path: BookmarkPath, from: BookmarkPath, place: Place): BookmarkPath {
  // A bookmark never goes under itself, so its new parent survives taking it out.
  const moved = [...pathAfterDelete(place.toParent, from)!, place.index];
  if (isWithin(path, from)) return [...moved, ...path.slice(from.length)];
  return pathAfterInsert(pathAfterDelete(path, from)!, moved);
}

/**
 * The bookmark at `path`, or else the nearest there is: the last sibling left
 * at the deepest level that still exists, or the parent. Null for an empty tree.
 */
export function nearestPath<T extends { children: readonly T[] }>(
  tree: readonly T[],
  path: BookmarkPath,
): BookmarkPath | null {
  const found: BookmarkPath = [];
  let nodes = tree;
  for (const i of path) {
    if (!nodes.length) break;
    const at = Math.min(i, nodes.length - 1);
    found.push(at);
    if (at !== i) break;
    nodes = nodes[at].children;
  }
  return found.length ? found : null;
}
