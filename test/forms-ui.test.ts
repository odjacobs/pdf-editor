import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FieldLayer, type FieldLayerProps } from "../src/components/forms/FieldLayer";
import { FieldsPanel, type FieldsPanelProps } from "../src/components/forms/FieldsPanel";
import {
  align,
  clampInside,
  clampShift,
  columnOrder,
  defaultBounds,
  defaultSize,
  distribute,
  dropIndex,
  moveItem,
  newBounds,
  panelRows,
  resizeField,
  rowOrder,
  rubberBand,
  sameSize,
  snap,
  snapResize,
  toggled,
  typeAhead,
} from "../src/components/forms/layout";
import type { FieldSummary, FormField } from "../src/engine/form-types";
import type { Rect } from "../src/engine/types";

const at = (id: number, bounds: Rect) => ({ id, bounds });
const page = { width: 600, height: 800 };

describe("aligning", () => {
  const fields = [at(1, [10, 10, 50, 30]), at(2, [100, 50, 200, 60]), at(3, [30, 100, 40, 140])];

  it("moves the others to the anchor and leaves it", () => {
    expect(align(fields, "left", 1)).toEqual([at(2, [10, 50, 110, 60]), at(3, [10, 100, 20, 140])]);
    expect(align(fields, "right", 2)).toEqual([at(1, [160, 10, 200, 30]), at(3, [190, 100, 200, 140])]);
    expect(align(fields, "top", 3).map((c) => c.bounds[1])).toEqual([100, 100]);
    expect(align(fields, "bottom", 1).map((c) => c.bounds[3])).toEqual([30, 30]);
    expect(align(fields, "center", 1).map((c) => (c.bounds[0] + c.bounds[2]) / 2)).toEqual([30, 30]);
    expect(align(fields, "middle", 1).map((c) => (c.bounds[1] + c.bounds[3]) / 2)).toEqual([20, 20]);
  });

  it("gives nothing for no anchor or nothing to move", () => {
    expect(align(fields, "left", 9)).toEqual([]);
    expect(align([at(1, [0, 0, 5, 5]), at(2, [0, 9, 5, 14])], "left", 1)).toEqual([]);
  });

  it("evens the gaps between the two ends", () => {
    const row = [at(3, [100, 0, 120, 10]), at(1, [0, 0, 10, 10]), at(2, [15, 0, 45, 10])];
    expect(distribute(row, "horizontal")).toEqual([at(2, [40, 0, 70, 10])]);
    const column = row.map((f) => at(f.id, [f.bounds[1], f.bounds[0], f.bounds[3], f.bounds[2]]));
    expect(distribute(column, "vertical")).toEqual([at(2, [0, 40, 10, 70])]);
    expect(distribute(row.slice(0, 2), "horizontal")).toEqual([]);
  });

  it("copies the anchor's size", () => {
    const two = [at(1, [0, 0, 100, 20]), at(2, [5, 30, 15, 40])];
    expect(sameSize(two, "width", 1)).toEqual([at(2, [5, 30, 105, 40])]);
    expect(sameSize(two, "height", 1)).toEqual([at(2, [5, 30, 15, 50])]);
    expect(sameSize(two, "both", 1)).toEqual([at(2, [5, 30, 105, 50])]);
  });
});

describe("snapping", () => {
  const others: Rect[] = [[100, 100, 200, 120]];

  it("meets the nearest edge or middle within tolerance", () => {
    const s = snap([102, 300, 140, 310], others, 4);
    expect([s.dx, s.dy]).toEqual([-2, 0]);
    expect(s.guides).toEqual([{ axis: "x", at: 100 }]);
    // Its middle (148) to the other's middle (150).
    expect(snap([128, 300, 168, 310], others, 4).dx).toBe(2);
    expect(snap([300, 119, 340, 130], others, 4).dy).toBe(1);
    expect(snap([106, 300, 140, 310], others, 4)).toEqual({ dx: 0, dy: 0, guides: [] });
  });

  it("moves only the edge of the handle", () => {
    const s = snapResize([10, 10, 98, 50], "e", others, 4);
    expect([s.dx, s.dy]).toEqual([2, 0]);
    expect(s.guides).toEqual([{ axis: "x", at: 100 }]);
    expect(snapResize([98, 10, 300, 50], "w", others, 4).dx).toBe(2);
    expect(snapResize([10, 10, 98, 50], "n", others, 4).dx).toBe(0);
  });

  it("matches a size", () => {
    const s = snapResize([300, 300, 398, 319], "se", others, 4);
    expect([s.dx, s.dy]).toEqual([2, 1]);
    expect(s.guides).toEqual([
      { axis: "x", at: 400 },
      { axis: "y", at: 320 },
    ]);
  });
});

describe("keeping on the page", () => {
  it("moves a box in, and cuts only what is too big", () => {
    expect(clampInside([-5, 790, 15, 810], page)).toEqual([0, 780, 20, 800]);
    expect(clampInside([10, 10, 900, 20], page)).toEqual([0, 10, 600, 20]);
  });

  it("holds a group together", () => {
    const rects: Rect[] = [[10, 10, 20, 20], [500, 700, 590, 790]];
    expect(clampShift(rects, -50, 50, page)).toEqual([-10, 10]);
    expect(clampShift([[-5, 0, 10, 10]], -3, 0, page)).toEqual([0, 0]);
  });

  it("resizes to no less than 6 points and no further than the page", () => {
    expect(resizeField([100, 100, 200, 150], "se", -500, -500, page)).toEqual([100, 100, 106, 106]);
    expect(resizeField([100, 100, 200, 150], "nw", -500, -500, page)).toEqual([0, 0, 200, 150]);
    expect(resizeField([100, 100, 200, 150], "e", 900, 99, page)).toEqual([100, 100, 600, 150]);
  });

  it("makes new fields", () => {
    expect(defaultSize("signature")).toEqual([180, 44]);
    expect(defaultBounds("text", [20, 30], page)).toEqual([20, 30, 170, 52]);
    expect(defaultBounds("checkbox", [599, 799], page)).toEqual([586, 786, 600, 800]);
    expect(newBounds([10, 10, 11, 40], page)).toEqual([10, 10, 16, 40]);
  });
});

describe("selecting and ordering", () => {
  const grid = [at(1, [200, 12, 250, 32]), at(2, [10, 10, 60, 30]), at(3, [10, 50, 60, 70]), at(4, [200, 45, 250, 65])];

  it("takes what a rectangle touches", () => {
    expect(rubberBand(grid, [0, 0, 10, 10])).toEqual([2]);
    expect(rubberBand(grid, [55, 25, 205, 46])).toEqual([1, 2, 4]);
    expect(rubberBand(grid, [300, 300, 400, 400])).toEqual([]);
  });

  it("adds at the end and takes out", () => {
    expect(toggled([1, 2], 3)).toEqual([1, 2, 3]);
    expect(toggled([1, 2], 1)).toEqual([2]);
  });

  it("reads by rows and by columns", () => {
    expect(rowOrder(grid)).toEqual([2, 1, 3, 4]);
    expect(columnOrder(grid)).toEqual([2, 3, 1, 4]);
  });

  it("does not chain a staircase into one row", () => {
    expect(rowOrder([at(1, [40, 0, 50, 20]), at(2, [20, 8, 30, 28]), at(3, [0, 16, 10, 36])])).toEqual([2, 1, 3]);
  });
});

const summary = (page: number, id: number, name: string, tabIndex = 0, calculated = false): FieldSummary => ({
  page,
  id,
  name,
  type: "text",
  tabIndex,
  calculated,
});

describe("the panel's lists", () => {
  const fields = [summary(2, 1, "Total", 1), summary(0, 5, "Name"), summary(2, 2, "Price", 0), summary(9, 1, "Gone")];

  it("heads each page and follows tab order", () => {
    expect(panelRows(fields, "", 3).map((r) => r.key)).toEqual(["p0", "0:5", "p2", "2:2", "2:1"]);
    expect(panelRows(fields, " TOT", 3).map((r) => r.key)).toEqual(["p2", "2:1"]);
    expect(panelRows(fields, "", 3)[2]).toMatchObject({ page: 2, count: 2 });
  });

  it("moves and drops", () => {
    expect(moveItem([1, 2, 3], 0, 1)).toEqual([2, 1, 3]);
    expect(moveItem([1, 2, 3], 0, -1)).toBeNull();
    expect(dropIndex(0, 2, true)).toBe(2);
    expect(dropIndex(2, 0, false)).toBe(0);
    expect(dropIndex(1, 0, true)).toBe(1);
  });

  it("jumps by name", () => {
    const names = [null, "Name", "Notes", "Price"];
    expect(typeAhead(names, "n", 1)).toBe(2);
    expect(typeAhead(names, "nn", 2)).toBe(1);
    expect(typeAhead(names, "no", 1)).toBe(2);
    expect(typeAhead(names, "z", 0)).toBe(-1);
  });
});

const field = (id: number, name: string, over: Partial<FormField> = {}): FormField => ({
  id,
  type: "text",
  name,
  tooltip: "",
  required: false,
  readOnly: false,
  visibility: "visible",
  bounds: [10, 10 * id * 3, 160, 10 * id * 3 + 22],
  rotation: 0,
  borderColor: null,
  borderWidth: 0,
  borderStyle: "solid",
  fillColor: null,
  textFont: "sans",
  textSize: 0,
  textColor: [0, 0, 0],
  tabIndex: id - 1,
  value: "",
  on: false,
  ...over,
});

const none = () => {};
const layer = (props: Partial<FieldLayerProps>) =>
  renderToStaticMarkup(
    createElement(FieldLayer, {
      page,
      scale: 1,
      fields: [field(1, "Name", { required: true }), field(2, "Agree", { type: "checkbox", visibility: "hidden" })],
      selected: [],
      onSelect: none,
      adding: null,
      onCreate: none,
      onChange: none,
      onEdit: none,
      onDelete: none,
      ...props,
    }),
  );

describe("the field layer as first drawn", () => {
  it("names each field and marks its state", () => {
    const html = layer({ selected: [2], showOrder: true });
    expect(html).toContain('aria-label="Text field Name, required"');
    expect(html).toContain('aria-label="Check box Agree, hidden, selected"');
    expect(html).toContain("unseen");
    expect(html).toMatch(/class="field-order"[^>]*>2</);
    expect(html.match(/data-handle=/g)).toHaveLength(8);
    expect(html).not.toContain("Align left");
    expect(html).not.toContain('aria-label="Duplicate"');
  });

  it("offers alignment for two or more", () => {
    const html = layer({ selected: [1, 2], onDuplicate: none });
    for (const label of ["Properties", "Duplicate", "Delete", "Align left", "Align middles", "Same size"]) {
      expect(html).toContain(`aria-label="${label}"`);
    }
    expect(html).toMatch(/aria-label="Distribute horizontally"[^>]*disabled/);
    expect(layer({})).not.toContain("data-handle");
  });

  it("shows proposals with their two buttons", () => {
    const html = layer({
      proposals: [{ type: "text", bounds: [0, 0, 90, 20], props: { name: "Date of birth" }, confidence: 0.9, why: "a line" }],
    });
    expect(html).toContain('aria-label="Accept Date of birth"');
    expect(html).toContain('aria-label="Dismiss Date of birth"');
  });
});

const panel = (props: Partial<FieldsPanelProps>) =>
  renderToStaticMarkup(
    createElement(FieldsPanel, {
      fields: [summary(0, 1, "Name", 0, true)],
      pageCount: 1,
      selected: null,
      onSelect: none,
      onRename: none,
      onDelete: none,
      onEdit: none,
      onReorder: none,
      tabOrder: () => "rows" as const,
      onTabOrder: none,
      busy: false,
      ...props,
    }),
  );

describe("the fields panel as first drawn", () => {
  it("says when there are no fields", () => {
    expect(panel({ fields: [] })).toContain("This document has no form fields.");
  });

  it("is a tree with its page heading, views and filter", () => {
    const html = panel({});
    expect(html).toContain('role="tree"');
    expect(html).toContain("aria-activedescendant=");
    expect(html).toContain('aria-label="Tab order for page 1"');
    expect(html).toContain("Calculation order");
    expect(html).toContain('aria-label="Filter fields by name"');
    expect(html).toContain("1 field<");
  });
});
