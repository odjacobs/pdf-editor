/// The path large files take: read from disk as needed, with saves that only
/// add to the file. Small fixtures stand in for large files here; what
/// matters is that the engine is given something to read from, not bytes.
import { describe, expect, it } from "vitest";
import { createEngine } from "../src/engine/engine";
import { bytesAccess, compose, type RandomAccess } from "../src/engine/revisions";
import type { AnnotSpec, SaveResult } from "../src/engine/types";
import { fixture, mupdf, validatePdf } from "./helpers";

const box = (x: number): AnnotSpec => ({ type: "Square", rect: [x, 100, x + 40, 140], color: [1, 0, 0], width: 1 });
const note = (text: string): AnnotSpec => ({ type: "FreeText", rect: [72, 300, 300, 330], text, color: [0, 0, 0], fontSize: 12 });

/** A file "on disk": readable at any position, and replaceable as a save would replace it. */
function disk(initial: Uint8Array) {
  let bytes = initial;
  let reads = 0;
  const access = (): RandomAccess => {
    const mine = bytesAccess(bytes);
    return { size: mine.size, read: (...args) => (reads++, mine.read(...args)) };
  };
  return {
    access,
    get bytes() {
      return bytes;
    },
    get reads() {
      return reads;
    },
    /** Write a save the way the app does, and return the file's new contents. */
    write(save: SaveResult): Uint8Array {
      if (save.bytes) bytes = save.bytes;
      else {
        const { offset, tail } = save.append!;
        const next = new Uint8Array(offset + tail.length);
        next.set(bytes.subarray(0, offset));
        next.set(tail, offset);
        bytes = next;
      }
      return bytes;
    },
  };
}

const sample = () => mupdf.Document.openDocument(fixture("sample.pdf"), "application/pdf").asPDF()!;
const variants: Record<string, { bytes: () => Uint8Array; password?: string }> = {
  "a plain file": { bytes: () => fixture("sample.pdf") },
  "a file with a compressed object index": {
    bytes: () => sample().saveToBuffer("objstms=yes,compress=yes").asUint8Array().slice(),
  },
  "an encrypted file": {
    bytes: () => sample().saveToBuffer("encrypt=aes-256,user-password=open").asUint8Array().slice(),
    password: "open",
  },
  "an encrypted file with a compressed object index": {
    bytes: () => sample().saveToBuffer("objstms=yes,encrypt=aes-128,user-password=open").asUint8Array().slice(),
    password: "open",
  },
};

describe.each(Object.entries(variants))("%s read from disk", (_name, variant) => {
  const open = () => {
    const file = disk(variant.bytes());
    const engine = createEngine(mupdf);
    engine.open(file.access(), variant.password);
    return { file, engine };
  };

  it("saves by adding to the file, leaving the original bytes alone", () => {
    const { file, engine } = open();
    const original = file.bytes;
    engine.addAnnotation(0, box(100));
    engine.addAnnotation(1, note("Added later"));
    const save = engine.save();
    expect(save.bytes).toBeUndefined();
    expect(save.reread).toBe("same");
    expect(save.append!.offset).toBe(original.length);
    expect(save.append!.tail.length).toBeLessThan(4000);
    expect(save.info.dirty).toBe(false);

    const written = file.write(save);
    expect(written.subarray(0, original.length)).toEqual(original);
    const check = validatePdf(written, variant.password);
    expect(check.pages).toBe(6);

    const again = createEngine(mupdf);
    again.open(written, variant.password);
    expect(again.getAnnotations(0).map((a) => a.type)).toEqual(["Square"]);
    expect(again.getAnnotations(1)[0].contents).toBe("Added later");
  });

  it("carries on after a save, with its history, reading the file as it now is", () => {
    const { file, engine } = open();
    engine.addAnnotation(0, box(100));
    file.write(engine.save());
    engine.rebase(file.access());
    engine.addAnnotation(0, box(200));
    expect(engine.undo().dirty).toBe(false);
    expect(engine.undo()).toMatchObject({ canUndo: false, dirty: true });
    expect(engine.getAnnotations(0)).toHaveLength(0);
    engine.redo();
    engine.redo();
    engine.addAnnotation(0, box(300));

    // The second save replaces what the first one added; it does not pile up after it.
    const second = engine.save();
    const written = file.write(second);
    validatePdf(written, variant.password);
    const again = createEngine(mupdf);
    again.open(written, variant.password);
    expect(again.getAnnotations(0)).toHaveLength(3);
    const sections = (new TextDecoder("latin1").decode(written.subarray(second.append!.offset)).match(/%%EOF/g) ?? []).length;
    expect(sections).toBe(1);
  });

  it("writes nothing after the original when every edit has been undone", () => {
    const { file, engine } = open();
    const original = file.bytes;
    engine.addAnnotation(0, box(100));
    file.write(engine.save());
    engine.rebase(file.access());
    engine.undo();
    expect(file.write(engine.save())).toEqual(original);
  });

  it("rewrites the file when something was removed, so that it is really gone", () => {
    const { file, engine } = open();
    engine.addAnnotation(0, box(100));
    engine.deletePages([5]);
    const save = engine.save();
    expect(save.append).toBeUndefined();
    expect(save.reread).toBe("replaced");
    const written = file.write(save);
    expect(validatePdf(written, variant.password).text.join("")).not.toContain("Sample page 6");
    expect(engine.rebase(file.access(), true)).toMatchObject({ canUndo: false, dirty: false });
    expect(engine.getAnnotations(0)).toHaveLength(1);
    // From here it adds to the rewritten file.
    engine.addAnnotation(0, box(200));
    const next = engine.save();
    expect(next.append!.offset).toBe(written.length);
    expect(validatePdf(file.write(next), variant.password).pages).toBe(5);
  });

  it("rewrites the file compactly when asked to", () => {
    const { engine } = open();
    engine.addAnnotation(0, box(100));
    const save = engine.save({ optimize: true });
    expect(save.reread).toBe("replaced");
    expect(validatePdf(save.bytes!, variant.password).pages).toBe(6);
  });
});

describe("history", () => {
  it("survives a long run of edits, undos and redos", () => {
    const file = disk(fixture("sample.pdf"));
    const engine = createEngine(mupdf);
    engine.open(file.access());
    // A simple model of what the document should hold: the boxes on page 1.
    let done: number[] = [];
    let undone: number[] = [];
    let seed = 12345;
    const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let i = 0; i < 120; i++) {
      const r = random();
      if (r < 0.5) {
        engine.addAnnotation(0, box(i));
        done.push(i);
        undone = [];
      } else if (r < 0.75) {
        const info = engine.undo();
        if (done.length) undone.push(done.pop()!);
        expect(info.canUndo).toBe(done.length > 0);
      } else if (r < 0.9) {
        engine.redo();
        if (undone.length) done.push(undone.pop()!);
      } else {
        file.write(engine.save());
        engine.rebase(file.access());
        validatePdf(file.bytes);
      }
      const lefts = engine.getAnnotations(0).map((a) => Math.round(a.bounds[0]) + 1);
      expect(lefts).toEqual(done.map((x) => Math.round(x)));
    }
  });

  it("goes back to the document as it was when an edit fails part-way", () => {
    const engine = createEngine(mupdf);
    engine.open(fixture("sample.pdf"));
    engine.addAnnotation(0, box(100));
    expect(() => engine.addAnnotation(0, { type: "Stamp", rect: [0, 0, 50, 50], image: new Uint8Array([1, 2, 3]) })).toThrow();
    expect(engine.getAnnotations(0)).toHaveLength(1);
    expect(engine.undo().canUndo).toBe(false);
  });

  it("does not read the file again to record an edit", () => {
    const file = disk(sample().saveToBuffer("").asUint8Array().slice());
    const engine = createEngine(mupdf);
    engine.open(file.access());
    engine.renderPage(0, 0.2);
    const before = file.reads;
    engine.addAnnotation(0, box(100));
    // Reloading reads the index and the page again, but never the whole file.
    expect(file.reads - before).toBeLessThan(40);
  });
});

describe("compose", () => {
  it("reads across the original and the sections after it", () => {
    const base = bytesAccess(Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7]));
    const file = compose(base, 6, [Uint8Array.from([10, 11]), Uint8Array.from([20, 21, 22])]);
    expect(file.size).toBe(11);
    const all = new Uint8Array(13);
    expect(file.read(all, 1, 12, 0)).toBe(11);
    expect([...all]).toEqual([0, 0, 1, 2, 3, 4, 5, 10, 11, 20, 21, 22, 0]);
    const part = new Uint8Array(4);
    expect(file.read(part, 0, 4, 5)).toBe(4);
    expect([...part]).toEqual([5, 10, 11, 20]);
    expect(file.read(part, 0, 4, 11)).toBe(0);
  });
});
