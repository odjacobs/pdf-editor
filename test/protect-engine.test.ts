import { expect, it } from "vitest";
import { createEngine } from "../src/engine/engine";
import { ALL_PERMISSIONS } from "../src/engine/security";
import { PASSWORD_REQUIRED } from "../src/engine/types";
import { embed } from "../src/engine/sign-prepare";
import { fixture, mupdf, openFixture, validatePdf } from "./helpers";

const reopen = (bytes: Uint8Array, password?: string) => {
  const engine = createEngine(mupdf);
  const info = engine.open(bytes, password);
  return { engine, info };
};

it("protects a document with passwords at the next save, and holds a reader to what is allowed", () => {
  const { engine } = openFixture("sample.pdf");
  expect(engine.security()).toMatchObject({ encrypted: false, fullAccess: true });
  const info = engine.setSecurity({ openPassword: "open sesame", permissionsPassword: "owner, = \"x\"", permissions: { ...ALL_PERMISSIONS, edit: false, assemble: false, annotate: false, fillForms: false }, method: "aes-256" });
  expect(info.dirty).toBe(true);
  expect(engine.security().pending).toBe(true);
  const saved = engine.save();
  expect(saved.info.dirty).toBe(false);
  // The engine goes on with the protected file, with full rights.
  expect(engine.security()).toMatchObject({ encrypted: true, method: "AES 256-bit", openPassword: true, fullAccess: true });
  expect(engine.security().pending).toBeUndefined();
  engine.addAnnotation(0, { type: "Square", rect: [50, 50, 90, 90], color: [1, 0, 0], width: 1 });

  const bytes = saved.bytes!;
  expect(new TextDecoder("latin1").decode(bytes)).not.toContain("Sample page");
  validatePdf(bytes, "open sesame");
  expect(() => reopen(bytes)).toThrow(PASSWORD_REQUIRED);
  expect(() => reopen(bytes, "wrong")).toThrow(PASSWORD_REQUIRED);

  const reader = reopen(bytes, "open sesame").engine;
  expect(reader.security()).toMatchObject({ fullAccess: false, permissions: { edit: false, print: true, copy: true } });
  expect(() => reader.addAnnotation(0, { type: "Square", rect: [50, 50, 90, 90], color: [1, 0, 0], width: 1 })).toThrow(/has protection.*add or change comments/);
  expect(() => reader.rotatePages([0], 90)).toThrow(/has protection.*change its pages/);
  expect(() => reader.setSecurity(null)).toThrow(/permissions password/);
  expect(() => reader.unlock("nope")).toThrow(/not the document's permissions password/);
  expect(() => reader.unlock("open sesame")).toThrow(/not the document's permissions password/);
  expect(reader.security().fullAccess).toBe(false);
  reader.unlock('owner, = "x"');
  expect(reader.security().fullAccess).toBe(true);
  reader.rotatePages([0], 90);

  // Protection taken off again.
  reader.setSecurity(null);
  const open = reader.save().bytes!;
  expect(reopen(open).engine.security()).toMatchObject({ encrypted: false, fullAccess: true });
  validatePdf(open);
});

it("lets a reader comment where only commenting is allowed", () => {
  const { engine } = openFixture("sample.pdf");
  engine.setSecurity({ permissionsPassword: "owner", permissions: { ...ALL_PERMISSIONS, edit: false, assemble: false }, method: "aes-128" });
  const bytes = engine.save().bytes!;
  const reader = reopen(bytes).engine;
  expect(reader.security()).toMatchObject({ encrypted: true, openPassword: false, fullAccess: false });
  reader.addAnnotation(0, { type: "Square", rect: [50, 50, 90, 90], color: [1, 0, 0], width: 1 });
  expect(() => reader.deletePages([1])).toThrow(/has protection/);
  // Saved again, it is still protected as before.
  const again = reader.save().bytes!;
  expect(reopen(again).engine.security()).toMatchObject({ encrypted: true, fullAccess: false, permissions: { edit: false } });
});

it("redacts what is marked, so that it is gone from the saved file", () => {
  const { engine } = openFixture("sample.pdf");
  const hits = engine.findToRedact([0, 1, 2, 3, 4, 5], [{ kind: "text", text: "quick brown fox" }]);
  expect(hits).toHaveLength(6);
  const { ids } = engine.addRedactMarks(hits.map(({ page, quads }) => ({ page, quads, look: { overlay: "REDACTED" } })));
  expect(ids).toHaveLength(6);
  expect(engine.redactMarks()).toHaveLength(6);
  expect(engine.redactMarks([0])[0].text).toContain("quick brown fox");
  engine.removeRedactMarks(5, [engine.redactMarks([5])[0].id]);
  const result = engine.applyRedactions();
  expect(result).toMatchObject({ applied: 5, pages: [0, 1, 2, 3, 4], leftBehind: [] });
  expect(engine.redactMarks()).toHaveLength(0);
  expect(() => engine.applyRedactions()).toThrow(/no redaction marks/);
  const bytes = engine.save().bytes!;
  const { text } = validatePdf(bytes);
  expect(text[0]).not.toContain("quick brown fox");
  expect(text[0]).toContain("Sample page 1");
  expect(text[0]).toContain("jumps over the lazy dog");
  expect(text[5]).toContain("quick brown fox");
  // Undone, the text is back; the marks too.
  engine.undo();
  expect(engine.redactMarks()).toHaveLength(5);
});

it("finds and removes hidden information, and the save after it is a fresh file", () => {
  const { engine } = openFixture("tier1.pdf");
  const kinds = engine.inspectHidden().map((item) => item.kind);
  expect(kinds).toEqual(expect.arrayContaining(["metadata", "attachments", "bookmarks", "hiddenLayers", "links"]));
  const { removed, info } = engine.removeHidden(["metadata", "attachments", "bookmarks", "hiddenLayers"]);
  expect(removed.attachments).toBe(1);
  expect(info.dirty).toBe(true);
  expect(() => engine.removeHidden(["attachments"])).toThrow(/found no data of that kind/);
  const bytes = engine.save().bytes!;
  validatePdf(bytes);
  const after = reopen(bytes).engine.inspectHidden().map((item) => item.kind);
  expect(after).not.toContain("attachments");
  expect(after).not.toContain("bookmarks");
  expect(after).not.toContain("hiddenLayers");
  expect(after).toContain("links");
  expect(new TextDecoder("latin1").decode(bytes)).not.toContain("NOTE LAYER TEXT");
});

const request = { where: { page: 0, bounds: [300, 600, 500, 660] as [number, number, number, number] }, signer: "Ada Lovelace", reason: "I approve", look: { showName: true, showDate: true, showReason: true, showLocation: false, showLabels: true }, date: "2026-12-23T12:00:00+00:00" };
/** A stand-in for the signature native code would compute: any DER sequence. */
const blob = new Uint8Array([0x30, 0x82, 0x01, 0x00, ...Array.from({ length: 256 }, (_, i) => i & 255)]);

it("leaves room for a signature, and then only ever adds to the signed file", () => {
  const { engine } = openFixture("sample.pdf");
  engine.addAnnotation(0, { type: "Square", rect: [50, 50, 90, 90], color: [1, 0, 0], width: 1 });
  expect(() => engine.prepareSignature(request)).toThrow(/Save the document/);
  engine.save();
  const prepared = engine.prepareSignature(request);
  // A document held in memory comes whole.
  expect(prepared.offset).toBe(0);
  const [a, b, c, d] = prepared.byteRange;
  expect(a).toBe(0);
  expect(c + d).toBe(prepared.tail.length);
  expect(prepared.contents).toEqual({ offset: b + 1, length: c - b - 2 });
  const signed = embed(prepared.tail, prepared.contents, blob);
  engine.rebase(signed, true);
  const [first] = engine.signatures();
  expect(first).toMatchObject({ signer: "Ada Lovelace", reason: "I approve", coversWholeFile: true, changesAfter: [], allowed: { ok: true } });
  expect([...first.contents]).toEqual([...blob]);
  expect(engine.formFields(0).some((f) => f.type === "signature")).toBe(true);

  // A later change is added after the signed bytes, which stay as they were.
  engine.addAnnotation(1, { type: "Square", rect: [50, 50, 90, 90], color: [0, 0, 1], width: 1 });
  const later = engine.save().bytes!;
  expect(later.length).toBeGreaterThan(signed.length);
  expect([...later.subarray(0, signed.length)]).toEqual([...signed]);
  validatePdf(later);
  const after = reopen(later).engine.signatures();
  expect(after[0]).toMatchObject({ coversWholeFile: false, allowed: { ok: true } });
  expect(after[0].changesAfter.map((change) => change.kind)).toEqual(["comments"]);

  // A second signature goes after the first.
  const again = reopen(later).engine;
  const second = again.prepareSignature({ ...request, where: { page: 1, bounds: [300, 600, 500, 660] }, signer: "Grace Hopper" });
  const twice = embed(second.tail, second.contents, blob);
  expect([...twice.subarray(0, later.length)]).toEqual([...later]);
  again.rebase(twice, true);
  expect(again.signatures().map((s) => [s.signer, s.coversWholeFile])).toEqual([["Ada Lovelace", false], ["Grace Hopper", true]]);
});

it("takes back a signature that could not be made, leaving the file as it was", () => {
  const { engine } = openFixture("sample.pdf");
  engine.addAnnotation(0, { type: "Square", rect: [50, 50, 90, 90], color: [1, 0, 0], width: 1 });
  engine.save();
  expect(() => engine.abandonSignature()).toThrow(/no incomplete signature/);
  const prepared = engine.prepareSignature(request);
  const before = prepared.tail.subarray(0, prepared.byteRange[1] - 2000);
  const back = engine.abandonSignature();
  expect(back.info).toMatchObject({ dirty: false, canRedo: false });
  expect(engine.signatures()).toHaveLength(0);
  expect(engine.formFields(0).some((f) => f.type === "signature")).toBe(false);
  // What goes back to disk is what lay there before room for the signature was added.
  expect(back.bytes!.length).toBeLessThan(prepared.tail.length);
  expect([...back.bytes!.subarray(0, 1024)]).toEqual([...before.subarray(0, 1024)]);
  validatePdf(back.bytes!);
  // And signing can be tried again.
  const again = engine.prepareSignature(request);
  engine.rebase(embed(again.tail, again.contents, blob), true);
  expect(engine.signatures()).toHaveLength(1);
});

it("does not sign a protected document that forbids it", () => {
  const { engine } = openFixture("sample.pdf");
  engine.setSecurity({ permissionsPassword: "owner", permissions: { ...ALL_PERMISSIONS, edit: false, annotate: false, fillForms: false }, method: "aes-256" });
  const reader = reopen(engine.save().bytes!).engine;
  expect(() => reader.prepareSignature(request)).toThrow(/has protection.*sign it/);
  void fixture;
});

it("holds exporting, a smaller copy and a standards copy to the document's protection", () => {
  const { engine } = openFixture("sample.pdf");
  // A change of protection that is not saved yet would not be in a copy written now.
  engine.setSecurity({ permissionsPassword: "owner", permissions: { ...ALL_PERMISSIONS, copy: false, edit: false }, method: "aes-256" });
  expect(() => engine.optimize({ removeUnused: true })).toThrow(/Save the document first/);
  expect(() => engine.convertToStandard({ standard: "PDF/A-2b" })).toThrow(/Save the document first/);
  const reader = reopen(engine.save().bytes!).engine;
  expect(reader.security()).toMatchObject({ encrypted: true, fullAccess: false, permissions: { copy: false } });

  for (const take of [
    () => reader.exportText([0], { between: "nothing" }),
    () => reader.exportWord([0], { layout: "flow" }),
    () => reader.exportExcel([0], { sheets: "pages" }),
    () => reader.exportPowerPoint([0], { slides: "pictures" }),
    () => reader.exportImage(0, { format: "png", dpi: 72 }),
    () => reader.pagePictures(0),
    () => reader.pageLayout(0),
  ]) {
    expect(take).toThrow(/has protection. You cannot copy its content/);
  }
  expect(() => reader.optimize({ removeUnused: true })).toThrow(/has protection. You cannot change its content/);
  // PDF/A allows no protection: a copy without it is not for a reader to make.
  expect(() => reader.convertToStandard({ standard: "PDF/A-2b", allowLoss: true })).toThrow(/To create a copy without protection, type the permissions password/);

  reader.unlock("owner");
  expect(reader.exportText([0], { between: "nothing" }).length).toBeGreaterThan(10);
  const smaller = reader.optimize({ removeUnused: true });
  // The smaller copy is protected as the file is.
  expect(reopen(smaller.bytes).engine.security()).toMatchObject({ encrypted: true, fullAccess: false, permissions: { copy: false } });
  expect(reader.convertToStandard({ standard: "PDF/A-2b", allowLoss: true }).bytes).toBeDefined();
});
