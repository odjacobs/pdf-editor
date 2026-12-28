import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HiddenInfoDialog } from "../src/components/protect/HiddenInfoDialog";
import {
  choicesFromPermissions,
  CHANGE_OPTIONS,
  formFrom,
  HIDDEN_LABELS,
  hexToRgb,
  hitRows,
  markName,
  moveRect,
  overlayText,
  passwordHint,
  patternsFrom,
  permissionsFromChoices,
  PRINT_OPTIONS,
  regexError,
  rgbToHex,
  securityErrors,
  settingsFrom,
  splitContext,
  type FindForm,
  type SecurityForm,
} from "../src/components/protect/protect";
import { RedactApplyDialog } from "../src/components/protect/RedactApplyDialog";
import { RedactLayer, type RedactLayerProps } from "../src/components/protect/RedactLayer";
import { SecurityDialog } from "../src/components/protect/SecurityDialog";
import type { Permission, Permissions, RedactMark, SecurityInfo } from "../src/engine/protect-types";

const PERMISSIONS: Permission[] = ["print", "printHigh", "copy", "edit", "annotate", "fillForms", "assemble", "accessibility"];
const flags = (bits: number) => Object.fromEntries(PERMISSIONS.map((p, i) => [p, !!(bits & (1 << i))])) as Permissions;
const all = flags(255);
const info: SecurityInfo = { encrypted: false, method: null, openPassword: false, fullAccess: true, permissions: all };
const labels = Object.fromEntries(PERMISSIONS.map((p) => [p, `Label ${p}`])) as Record<Permission, string>;
const nothing = () => {};

describe("permissions as choices", () => {
  it("round trips every choice", () => {
    for (const { value: printing } of PRINT_OPTIONS) {
      for (const { value: changes } of CHANGE_OPTIONS) {
        for (const copy of [true, false]) {
          for (const accessibility of [true, false]) {
            const choices = { printing, changes, copy, accessibility };
            expect(choicesFromPermissions(permissionsFromChoices(choices))).toEqual(choices);
          }
        }
      }
    }
  });

  it("maps any flags to a choice that allows no more", () => {
    for (let bits = 0; bits < 256; bits++) {
      const given = flags(bits);
      const got = permissionsFromChoices(choicesFromPermissions(given));
      // Commenting includes filling in forms; a full set of changes includes moving pages.
      const implied = { ...given, fillForms: given.fillForms || given.annotate, assemble: given.assemble || (given.edit && given.annotate) };
      for (const p of PERMISSIONS) if (got[p]) expect(implied[p], `${bits} ${p}`).toBe(true);
      expect([got.copy, got.accessibility, got.print]).toEqual([given.copy, given.accessibility, given.print]);
    }
  });
});

describe("protection form", () => {
  const form = (more: Partial<SecurityForm>): SecurityForm => ({ ...formFrom(info), ...more });

  it("starts from the document with no passwords", () => {
    const f = formFrom({ ...info, encrypted: true, method: "AES 128-bit", openPassword: true, permissions: flags(0) });
    expect(f).toMatchObject({ requireOpen: true, restrict: true, method: "aes-128", openPassword: "", permissionsPassword: "" });
    expect(formFrom(info)).toMatchObject({ requireOpen: false, restrict: false, method: "aes-256" });
  });

  it("checks confirmations, the permissions password and that the two differ", () => {
    expect(securityErrors(form({})).nothing).toBeTruthy();
    expect(securityErrors(form({ requireOpen: true, openPassword: "a", openConfirm: "b" })).openConfirm).toContain("not the same");
    const restrict = { restrict: true, choices: { ...formFrom(info).choices, copy: false } };
    expect(securityErrors(form(restrict)).permissionsPassword).toBeTruthy();
    const same = { ...restrict, requireOpen: true, openPassword: "x", openConfirm: "x", permissionsPassword: "x", permissionsConfirm: "x" };
    expect(securityErrors(form(same)).permissionsPassword).toContain("different from");
    expect(securityErrors(form({ ...same, permissionsPassword: "y", permissionsConfirm: "y" }))).toEqual({});
  });

  it("builds settings from what is ticked only", () => {
    const f = form({ requireOpen: true, openPassword: "a", permissionsPassword: "left over" });
    expect(settingsFrom(f)).toEqual({ openPassword: "a", permissions: all, method: "aes-256" });
  });

  it("hints at length", () => {
    expect(passwordHint("")).toBe("");
    expect(passwordHint("abc")).toContain("Short");
    expect(passwordHint("abcdefgh")).toContain("Fair");
    expect(passwordHint("abcdefghijkl")).toContain("Good");
  });
});

describe("finding", () => {
  const form: FindForm = { mode: "words", words: " a \n\nb c\na", matchCase: true, wholeWord: false, kinds: [], regex: "" };

  it("makes patterns", () => {
    expect(patternsFrom(form)).toEqual([
      { kind: "text", text: "a", matchCase: true, wholeWord: false },
      { kind: "text", text: "b c", matchCase: true, wholeWord: false },
    ]);
    expect(patternsFrom({ ...form, mode: "patterns", kinds: ["date", "email"] })).toEqual([{ kind: "email" }, { kind: "date" }]);
    expect(patternsFrom({ ...form, mode: "patterns" })).toHaveProperty("error");
    expect(patternsFrom({ ...form, mode: "regex", regex: "\\d+" })).toEqual([{ kind: "regex", source: "\\d+", matchCase: true }]);
  });

  it("says what is wrong with a regular expression", () => {
    expect(regexError("(a")).toContain("regular expression is not complete");
    expect(regexError("a*")).toContain("empty");
    expect(regexError("a+")).toBeNull();
  });

  it("groups by page and splits the context", () => {
    const hit = (page: number, text: string) => ({ page, text, quads: [], pattern: 0, context: text });
    expect(hitRows([hit(2, "a"), hit(0, "b"), hit(2, "c")]).map((r) => (r.kind === "page" ? `p${r.page}:${r.count}` : r.index))).toEqual([
      "p0:1", 1, "p2:2", 0, 2,
    ]);
    expect(splitContext("Call John  Smith today", "john smith")).toEqual({ before: "Call ", match: "John Smith", after: " today" });
    expect(splitContext(`${"x".repeat(80)}KEY`, "KEY").before).toHaveLength(31);
  });
});

const mark: RedactMark = {
  id: 1,
  page: 2,
  quads: [[10, 10, 50, 10, 10, 20, 50, 20]],
  bounds: [10, 10, 50, 20],
  look: { fill: [0, 0, 0], overlay: "REDACTED", overlayColor: [1, 1, 1], repeat: false },
  text: "John Smith",
};

describe("marks", () => {
  it("are named by page and text", () => {
    expect(markName(mark)).toBe("Redaction mark, page 3: 'John Smith'");
    expect(markName({ ...mark, text: "a".repeat(60) })).toContain("…'");
    expect(markName({ ...mark, text: "" })).toContain("no text");
  });

  it("move within the page", () => {
    expect(moveRect([10, 10, 50, 20], -100, 1000, { width: 100, height: 100 })).toEqual([0, 90, 40, 100]);
  });

  it("repeat their words and convert colours", () => {
    expect(overlayText(mark.look, 100, 20, 10)).toBe("REDACTED");
    expect(overlayText({ ...mark.look, repeat: true }, 200, 40, 10).split(" ").length).toBeGreaterThan(4);
    expect(rgbToHex(hexToRgb("#336699"))).toBe("#336699");
  });

  it("are drawn with names, and a bar when selected", () => {
    const props: RedactLayerProps = {
      page: { width: 600, height: 800 },
      scale: 1,
      marks: [mark],
      selected: [1],
      drawing: true,
      onSelect: nothing,
      onCreate: nothing,
      onChange: nothing,
      onDelete: nothing,
      onLook: nothing,
    };
    const html = renderToStaticMarkup(createElement(RedactLayer, props));
    expect(html).toContain("Redaction mark, page 3: &#x27;John Smith&#x27;");
    expect(html).toContain('role="toolbar"');
    expect(html).toContain("data-handle");
    const text = { ...mark, quads: [mark.quads[0], mark.quads[0]] };
    expect(renderToStaticMarkup(createElement(RedactLayer, { ...props, marks: [text] }))).not.toContain("data-handle");
  });
});

describe("dialogs", () => {
  const security = (more: Partial<SecurityInfo>) =>
    renderToStaticMarkup(
      createElement(SecurityDialog, { open: true, info: { ...info, ...more }, labels, onApply: nothing, onClose: nothing }),
    );

  it("has no controls without full access", () => {
    const html = security({ encrypted: true, method: "AES 256-bit", fullAccess: false });
    expect(html).toContain("you must type the permissions password");
    expect(html).not.toContain("<input");
  });

  it("asks for passwords in password boxes, never filled in", () => {
    const html = security({ encrypted: true, openPassword: true });
    expect(html.match(/type="password"/g)).toHaveLength(2);
    expect(html).toContain("aria-describedby");
    expect(html).toContain("Remove protection");
  });

  it("lists what was left behind as a failure", () => {
    const html = renderToStaticMarkup(
      createElement(RedactApplyDialog, {
        open: true,
        marks: [mark],
        pageCount: 3,
        onApply: nothing,
        onClose: nothing,
        result: { applied: 1, pages: [2], alsoRemoved: { comments: 0, links: 0, fields: 0 }, leftBehind: [{ page: 2, text: "Smith" }] },
      }),
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("NOT complete");
  });

  it("names every hidden kind and says when there is none", () => {
    for (const label of Object.values(HIDDEN_LABELS)) expect(label.name && label.about).toBeTruthy();
    const html = renderToStaticMarkup(createElement(HiddenInfoDialog, { open: true, items: [], onRemove: nothing, onClose: nothing }));
    expect(html).toContain("The program found no hidden data");
  });
});
