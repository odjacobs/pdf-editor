import { describe, expect, it } from "vitest";
import { createEngine } from "../src/engine/engine";
import { objectOffsets, smallObjectBlocks } from "../src/engine/xref";
import { fixture, mupdf } from "./helpers";

const inflate = async (data: Uint8Array) =>
  new Uint8Array(await new Response(new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("deflate"))).arrayBuffer());

/** The offsets found in a file, and how many separate reads finding them took. */
async function offsetsOf(bytes: Uint8Array) {
  let reads = 0;
  const offsets = await objectOffsets(bytes.length, async (from, to) => (reads++, bytes.subarray(from, to)), inflate);
  return { offsets, reads };
}
const startsObject = (bytes: Uint8Array, at: number) => /^\d+ \d+ obj/.test(String.fromCharCode(...bytes.subarray(at, at + 24)));
const resave = (options: string) =>
  mupdf.Document.openDocument(fixture("sample.pdf"), "application/pdf").asPDF()!.saveToBuffer(options).asUint8Array().slice();

describe("reading a file's index of objects", () => {
  const kinds: [string, () => Uint8Array][] = [
    ["a plain table", () => resave("")],
    ["a packed index with packed objects", () => resave("objstms=yes,compress=yes")],
    ["an encrypted file", () => resave("encrypt=aes-256,user-password=open,owner-password=own")],
    ["a file as it comes", () => fixture("sample.pdf")],
  ];
  for (const [name, make] of kinds) {
    it("finds where every object starts in " + name, async () => {
      const bytes = make();
      const { offsets, reads } = await offsetsOf(bytes);
      expect(offsets).not.toBeNull();
      expect(offsets!.length).toBeGreaterThan(5);
      for (const at of offsets!) expect(startsObject(bytes, at), "offset " + at).toBe(true);
      // Every object the file holds directly is found.
      const all = String.fromCharCode(...bytes).matchAll(/(?:^|[\r\n])(\d+ \d+ obj)/g);
      expect(offsets!.length).toBeGreaterThanOrEqual([...all].length * 0.9);
      expect(reads).toBeLessThan(12);
    });
  }

  it("follows the sections that edits have added", async () => {
    const engine = createEngine(mupdf);
    const base = resave("");
    engine.open(base);
    engine.addAnnotation(0, { type: "Text", at: [100, 100], text: "note", color: [1, 1, 0] });
    // Saved as a large file is: the original bytes with a section after them.
    const plain = await offsetsOf(base);
    const sections = engine.sections(0);
    const grown = new Uint8Array(base.length + sections[0].length);
    grown.set(base);
    grown.set(sections[0], base.length);
    const { offsets } = await offsetsOf(grown);
    expect(offsets).not.toBeNull();
    expect(offsets!.length).toBeGreaterThan(plain.offsets!.length);
    expect(offsets!.some((at) => at >= base.length)).toBe(true);
  });

  it("gives up on something that is not a PDF", async () => {
    expect((await offsetsOf(new TextEncoder().encode("not a pdf at all"))).offsets).toBeNull();
  });

  it("picks the blocks that hold the small objects", () => {
    // Objects at 0 (100 bytes), 100 (a large one) and 500100 (the rest of the file, small).
    const blocks = smallObjectBlocks([0, 100, 500_100], 500_200, 16_384, 65_536, 100);
    expect(blocks).toEqual([0, 30]);
    expect(smallObjectBlocks([0, 100, 500_100], 500_200, 16_384, 65_536, 1)).toHaveLength(1);
  });
});
