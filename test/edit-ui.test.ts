import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  apply,
  boundsAfter,
  cropFromHandles,
  croppedRect,
  handleCursor,
  isUpright,
  multiply,
  NO_CROP,
  pagePoint,
  pickObject,
  resizeFromHandle,
  rotateAbout,
  scaleAbout,
  shorten,
  translation,
  unturn,
} from "../src/components/edit/geometry";
import { LinkEditLayer } from "../src/components/edit/LinkEditLayer";
import { ObjectLayer } from "../src/components/edit/ObjectLayer";
import type { EditableLink, PageObject } from "../src/engine/edit-types";
import type { Quad, Rect } from "../src/engine/types";

const box = (id: number, bounds: Rect, editable = true) => ({ id, bounds, editable });
const quadOf = ([x0, y0, x1, y1]: Rect): Quad => [x0, y0, x1, y0, x0, y1, x1, y1];

describe("matrices", () => {
  it("moves, scales and turns about a point", () => {
    expect(apply(translation(3, -4), [10, 10])).toEqual([13, 6]);
    expect(apply(scaleAbout([10, 10], 2, 3), [10, 10])).toEqual([10, 10]);
    expect(apply(scaleAbout([10, 10], 2, 3), [11, 12])).toEqual([12, 16]);
    // Clockwise on screen: what is to the right goes below.
    expect(apply(rotateAbout([10, 10], 90), [15, 10])).toEqual([10, 15]);
    expect(apply(rotateAbout([10, 10], -90), [15, 10])).toEqual([10, 5]);
  });

  it("joins in the order given", () => {
    const both = multiply(translation(1, 0), scaleAbout([0, 0], 2, 2));
    expect(apply(both, [0, 0])).toEqual([2, 0]);
    const turned = multiply(rotateAbout([3, 4], 30), translation(5, 6));
    const [x, y] = apply(translation(5, 6), apply(rotateAbout([3, 4], 30), [7, 8]));
    expect(apply(turned, [7, 8])[0]).toBeCloseTo(x);
    expect(apply(turned, [7, 8])[1]).toBeCloseTo(y);
  });

  it("finds the box around what was moved", () => {
    expect(boundsAfter([0, 0, 40, 20], rotateAbout([20, 10], 90))).toEqual([10, -10, 30, 30]);
  });
});

describe("resizing by a handle", () => {
  const bounds: Rect = [10, 20, 110, 70];

  it("keeps the opposite handle still", () => {
    expect(resizeFromHandle(bounds, "se", 100, 0, false).bounds).toEqual([10, 20, 210, 70]);
    expect(resizeFromHandle(bounds, "nw", 50, 25, false).bounds).toEqual([60, 45, 110, 70]);
    const { matrix } = resizeFromHandle(bounds, "nw", 50, 25, false);
    expect(apply(matrix, [110, 70])).toEqual([110, 70]);
  });

  it("keeps the proportion of a corner and stretches a side one way", () => {
    expect(resizeFromHandle(bounds, "se", 100, 0, true).bounds).toEqual([10, 20, 210, 120]);
    expect(resizeFromHandle(bounds, "e", 100, 999, true).bounds).toEqual([10, 20, 210, 70]);
    expect(resizeFromHandle(bounds, "n", 999, -50, true).bounds).toEqual([10, -30, 110, 70]);
  });

  it("stops at two points without turning over", () => {
    expect(resizeFromHandle(bounds, "se", -500, -500, false).bounds).toEqual([10, 20, 12, 22]);
    expect(resizeFromHandle(bounds, "w", 500, 0, false).bounds).toEqual([108, 20, 110, 70]);
    const [x0, y0, x1, y1] = resizeFromHandle(bounds, "se", -500, -500, true).bounds;
    expect([x1 - x0, y1 - y0]).toEqual([4, 2]);
  });

  it("copes with a ruled line, which has no height", () => {
    const { bounds: next, matrix } = resizeFromHandle([0, 5, 100, 5], "se", 100, 30, true);
    expect(next).toEqual([0, 5, 200, 5]);
    expect(matrix.every(Number.isFinite)).toBe(true);
  });
});

describe("cropping", () => {
  const area: Rect = [0, 0, 200, 100];

  it("moves one edge inward by the distance dragged", () => {
    const left = cropFromHandles(NO_CROP, "left", 50, 0, area);
    expect(left).toEqual({ ...NO_CROP, left: 0.25 });
    const both = cropFromHandles(left, "bottom", 0, -25, area);
    expect(both).toEqual({ left: 0.25, top: 0, right: 0, bottom: 0.25 });
    expect(croppedRect(area, both)).toEqual([50, 0, 200, 75]);
  });

  it("stays in the picture and leaves some of it", () => {
    expect(cropFromHandles(NO_CROP, "right", 40, 0, area).right).toBe(0);
    expect(cropFromHandles({ ...NO_CROP, left: 0.5 }, "right", -999, 0, area).right).toBeCloseTo(0.49);
  });

  it("is offered for level pictures only", () => {
    expect(isUpright(quadOf(area))).toBe(true);
    // Upside down is still level.
    expect(isUpright([200, 100, 0, 100, 200, 0, 0, 0])).toBe(true);
    expect(isUpright([0, 0, 200, 20, -10, 100, 190, 120])).toBe(false);
    expect(isUpright([50, 0, 100, 50, 0, 50, 50, 100])).toBe(false);
  });
});

describe("which box a click takes", () => {
  it("is the one drawn last", () => {
    expect(pickObject([box(0, [0, 0, 50, 50]), box(1, [25, 25, 75, 75])], [30, 30])?.id).toBe(1);
    expect(pickObject([box(0, [0, 0, 50, 50])], [60, 60])).toBeNull();
  });

  it("is a box inside another, even when drawn under it", () => {
    const objects = [box(0, [10, 10, 20, 20]), box(1, [0, 0, 100, 100]), box(2, [5, 5, 50, 50])];
    expect(pickObject(objects, [15, 15])?.id).toBe(0);
    expect(pickObject(objects, [40, 40])?.id).toBe(2);
    expect(pickObject(objects, [90, 90])?.id).toBe(1);
    expect(pickObject([box(0, [0, 0, 9, 9]), box(1, [0, 0, 9, 9])], [1, 1])?.id).toBe(1);
  });

  it("prefers what can be changed, and widens thin lines", () => {
    const objects = [box(0, [0, 0, 100, 100]), box(1, [10, 10, 20, 20], false)];
    expect(pickObject(objects, [15, 15])?.id).toBe(0);
    expect(pickObject([objects[1]], [15, 15])?.id).toBe(1);
    expect(pickObject([box(0, [0, 50, 100, 50])], [40, 52])).toBeNull();
    expect(pickObject([box(0, [0, 50, 100, 50])], [40, 52], 6)?.id).toBe(0);
  });
});

describe("a turned page", () => {
  it("turns screen places and directions back to the page", () => {
    // Shown a quarter turn clockwise, the page's top-left is at the screen's top-right.
    expect(pagePoint(1, 0, 1, 600, 800)).toEqual([0, 0]);
    expect(unturn([1, 0], 1)).toEqual([0, -1]);
    expect(unturn([1, 0], 0)).toEqual([1, 0]);
    expect(handleCursor("e", 1)).toBe("ns-resize");
    expect(handleCursor("se", 1)).toBe("nesw-resize");
    expect(handleCursor("se", 2)).toBe("nwse-resize");
  });
});

describe("shortening", () => {
  it("takes out the middle", () => {
    expect(shorten("short", 40)).toBe("short");
    expect(shorten("abcdefghij", 5)).toBe("ab…ij");
    expect(Array.from(shorten("https://example.com/a/very/long/address/indeed.html", 40))).toHaveLength(40);
  });
});

describe("the layers as first drawn", () => {
  const none = () => {};
  const page = { width: 600, height: 800 };
  const picture: PageObject = { id: 0, kind: "image", bounds: [10, 10, 250, 190], quad: quadOf([10, 10, 250, 190]), key: "a", editable: true };
  const objects = (selected: number | null, list: PageObject[]) =>
    renderToStaticMarkup(
      createElement(ObjectLayer, {
        page,
        scale: 1,
        objects: list,
        selected,
        onSelect: none,
        onTransform: none,
        onDelete: none,
        onCrop: none,
        onReplace: none,
        onSavePicture: none,
        onOrder: none,
      }),
    );

  it("names each object and offers a picture its actions", () => {
    const html = objects(0, [picture, { ...picture, id: 1, kind: "path", editable: false }]);
    expect(html).toContain('aria-label="Picture, 240 by 180 points"');
    expect(html).toContain('aria-label="Drawing"');
    for (const label of ["Replace picture", "Crop picture", "Save picture", "Bring to front", "Send to back", "Delete"]) {
      expect(html).toContain(`aria-label="${label}"`);
    }
    expect(html.match(/data-handle=/g)).toHaveLength(9);
    expect(objects(null, [picture])).not.toContain("data-handle");
  });

  it("will not crop a tilted picture, and says why", () => {
    const html = objects(0, [{ ...picture, quad: [10, 30, 230, 10, 30, 190, 250, 170] }]);
    expect(html).toContain("A tilted picture cannot be cropped.");
  });

  it("labels links by where they lead", () => {
    const link: EditableLink = { id: 0, bounds: [0, 0, 100, 20], page: 3, at: null, uri: null };
    const html = renderToStaticMarkup(
      createElement(LinkEditLayer, {
        page,
        scale: 1,
        links: [link],
        selected: 0,
        onSelect: none,
        onCreate: none,
        onChange: none,
        onEdit: none,
        onDelete: none,
      }),
    );
    expect(html).toContain('aria-label="Link to page 4"');
    expect(html).toContain("Page 4</span>");
    expect(html.match(/data-handle=/g)).toHaveLength(8);
  });
});
