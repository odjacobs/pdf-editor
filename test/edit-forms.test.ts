import { describe, expect, it } from "vitest";
import {
  addPlace,
  dropPlace,
  indent,
  isWithin,
  moveDown,
  moveUp,
  nearestPath,
  nodeAt,
  outdent,
  pathAfterDelete,
  pathAfterInsert,
  pathAfterMove,
  type DropWhere,
  type Place,
} from "../src/components/edit/bookmarks";
import { parseAddress } from "../src/components/edit/LinkDialog";

interface Node {
  name: string;
  children: Node[];
}

const node = (name: string, ...children: Node[]): Node => ({ name, children });

/** a (b, c (d), e), f, g */
const sample = () => [node("a", node("b"), node("c", node("d")), node("e")), node("f"), node("g")];

const show = (nodes: readonly Node[]): string =>
  nodes.map((n) => (n.children.length ? `${n.name}(${show(n.children)})` : n.name)).join(" ");

/** The move as the engine is to do it: take out, then put at `index` under the parent named before. */
function apply(tree: Node[], from: number[], place: Place): Node[] {
  const list = (path: number[]) => path.reduce((nodes, i) => nodes[i].children, tree);
  const target = list(place.toParent);
  const [moved] = list(from.slice(0, -1)).splice(from[from.length - 1], 1);
  target.splice(place.index, 0, moved);
  return tree;
}

const after = (from: number[], place: Place | null) => show(apply(sample(), from, place!));

function allPaths(nodes: readonly Node[], above: number[] = []): number[][] {
  return nodes.flatMap((n, i) => [[...above, i], ...allPaths(n.children, [...above, i])]);
}

describe("bookmark paths", () => {
  it("finds nodes and ancestry", () => {
    expect(nodeAt(sample(), [0, 1, 0])?.name).toBe("d");
    expect(nodeAt(sample(), [2])?.name).toBe("g");
    expect(nodeAt(sample(), [0, 5])).toBeUndefined();
    expect(nodeAt(sample(), [])).toBeUndefined();
    expect(isWithin([0, 1, 0], [0, 1])).toBe(true);
    expect(isWithin([0, 1], [0, 1])).toBe(true);
    expect(isWithin([0], [0, 1])).toBe(false);
    expect(isWithin([0, 2], [0, 1])).toBe(false);
  });

  it("adds after the active bookmark, or at the top of an empty tree", () => {
    expect(addPlace(null)).toEqual({ toParent: [], index: 0 });
    expect(addPlace([2])).toEqual({ toParent: [], index: 3 });
    expect(addPlace([0, 1, 0])).toEqual({ toParent: [0, 1], index: 1 });
  });
});

describe("moving by keyboard", () => {
  it("moves up and down among siblings only", () => {
    expect(moveUp([0])).toBeNull();
    expect(moveUp([0, 0])).toBeNull();
    expect(after([0, 1], moveUp([0, 1]))).toBe("a(c(d) b e) f g");
    expect(after([2], moveUp([2]))).toBe("a(b c(d) e) g f");
    expect(moveDown(sample(), [2])).toBeNull();
    expect(moveDown(sample(), [0, 2])).toBeNull();
    expect(moveDown(sample(), [0, 1, 0])).toBeNull();
    // A later place under the same parent: the index is the one it ends up with.
    expect(moveDown(sample(), [0, 0])).toEqual({ toParent: [0], index: 1 });
    expect(after([0, 0], moveDown(sample(), [0, 0]))).toBe("a(c(d) b e) f g");
    expect(after([0], moveDown(sample(), [0]))).toBe("f a(b c(d) e) g");
  });

  it("indents to the end of the previous sibling's children", () => {
    expect(indent(sample(), [0])).toBeNull();
    expect(indent(sample(), [0, 0])).toBeNull();
    expect(indent(sample(), [0, 1, 0])).toBeNull();
    expect(indent(sample(), [1])).toEqual({ toParent: [0], index: 3 });
    expect(after([1], indent(sample(), [1]))).toBe("a(b c(d) e f) g");
    expect(after([0, 1], indent(sample(), [0, 1]))).toBe("a(b(c(d)) e) f g");
    expect(after([0, 2], indent(sample(), [0, 2]))).toBe("a(b c(d e)) f g");
  });

  it("outdents to just after the parent", () => {
    expect(outdent([0])).toBeNull();
    expect(outdent([2])).toBeNull();
    expect(after([0, 0], outdent([0, 0]))).toBe("a(c(d) e) b f g");
    expect(after([0, 2], outdent([0, 2]))).toBe("a(b c(d)) e f g");
    expect(outdent([0, 1, 0])).toEqual({ toParent: [0], index: 2 });
    expect(after([0, 1, 0], outdent([0, 1, 0]))).toBe("a(b c d e) f g");
  });
});

describe("dropping", () => {
  const drop = (from: number[], over: number[], where: DropWhere) => dropPlace(sample(), from, over, where);

  it("refuses itself and what is under it", () => {
    for (const where of ["before", "after", "into", "first"] as const) {
      expect(drop([0], [0], where)).toBeNull();
      expect(drop([0], [0, 1], where)).toBeNull();
      expect(drop([0], [0, 1, 0], where)).toBeNull();
    }
  });

  it("is nothing where it would not move", () => {
    expect(drop([1], [2], "before")).toBeNull();
    expect(drop([1], [0], "after")).toBeNull();
    expect(drop([0, 2], [0], "into")).toBeNull();
    expect(drop([0, 0], [0], "first")).toBeNull();
  });

  it("counts places after the move", () => {
    expect(after([0], drop([0], [2], "before"))).toBe("f a(b c(d) e) g");
    expect(after([0], drop([0], [2], "after"))).toBe("f g a(b c(d) e)");
    expect(after([2], drop([2], [0], "before"))).toBe("g a(b c(d) e) f");
    expect(after([0, 0], drop([0, 0], [0], "into"))).toBe("a(c(d) e b) f g");
    expect(after([2], drop([2], [0], "first"))).toBe("a(g b c(d) e) f");
    // Into a later bookmark, whose path changes once the dragged one is out.
    expect(after([0], drop([0], [1], "into"))).toBe("f(a(b c(d) e)) g");
    expect(after([1], drop([1], [0, 1, 0], "after"))).toBe("a(b c(d f) e) g");
  });

  it("gives the moved bookmark and every other their new paths", () => {
    const paths = allPaths(sample());
    for (const from of paths) {
      for (const over of paths) {
        for (const where of ["before", "after", "into", "first"] as const) {
          const place = dropPlace(sample(), from, over, where);
          if (!place) continue;
          const before = sample();
          const nodes = paths.map((p) => nodeAt(before, p)!);
          apply(before, from, place);
          paths.forEach((p, i) => expect(nodeAt(before, pathAfterMove(p, from, place))).toBe(nodes[i]));
        }
      }
    }
  });
});

describe("paths after other edits", () => {
  it("follows deletion and insertion", () => {
    expect(pathAfterDelete([0, 1, 0], [0, 1])).toBeNull();
    expect(pathAfterDelete([0, 2], [0, 1])).toEqual([0, 1]);
    expect(pathAfterDelete([0, 0], [0, 1])).toEqual([0, 0]);
    expect(pathAfterDelete([2, 0], [0])).toEqual([1, 0]);
    expect(pathAfterDelete([0], [0, 1])).toEqual([0]);
    expect(pathAfterInsert([0, 1, 0], [0, 1])).toEqual([0, 2, 0]);
    expect(pathAfterInsert([0, 0], [0, 1])).toEqual([0, 0]);
    expect(pathAfterInsert([1], [0, 0])).toEqual([1]);
    expect(pathAfterInsert([1], [0])).toEqual([2]);
  });

  it("keeps the same place, or the nearest one left", () => {
    expect(nearestPath(sample(), [0, 1])).toEqual([0, 1]);
    expect(nearestPath(sample(), [0, 3])).toEqual([0, 2]);
    expect(nearestPath(sample(), [3])).toEqual([2]);
    expect(nearestPath(sample(), [1, 0])).toEqual([1]);
    expect(nearestPath(sample(), [0, 7, 0])).toEqual([0, 2]);
    expect(nearestPath([], [0])).toBeNull();
  });
});

describe("link addresses", () => {
  const uri = (text: string) => parseAddress(text);

  it("takes web and mail addresses as typed", () => {
    for (const text of [
      "http://example.com",
      "https://example.com/a?b=1#c",
      "HTTPS://Example.com",
      "http://localhost:8080/x",
      "mailto:me@example.com",
      "mailto:me@example.com?subject=Hi",
      "mailto:a@example.com,b@example.com",
    ]) {
      expect(uri(`  ${text} `)).toEqual({ uri: text });
    }
  });

  it("puts https:// before a bare domain", () => {
    for (const text of ["example.com", "www.example.co.uk/path?q=1", "example.com:8443", "bücher.de"]) {
      expect(uri(text)).toEqual({ uri: `https://${text}` });
    }
  });

  it("refuses everything else", () => {
    for (const text of [
      "",
      "   ",
      "example",
      "me@example.com",
      "ftp://example.com",
      "file:///c:/x",
      "javascript:alert(1)",
      "http://",
      "http:/example.com",
      "mailto:",
      "mailto:nobody",
      "exa mple.com",
      "https://exa mple.com",
      "example.com:99999",
      "1.5",
      "/path",
      "-a.com",
    ]) {
      expect(uri(text), text).toHaveProperty("error");
    }
  });
});
