import { describe, expect, it } from "vitest";
import { inBlocks } from "../src/engine/blocks";
import type { RandomAccess } from "../src/engine/revisions";

/** A file of `size` bytes whose byte at n is n % 251, read through inBlocks, with a log of the reads made. */
function source(size: number, block: number, most: number, kept: number, blocks = new Map<number, Uint8Array>()) {
  const reads: [number, number][] = [];
  const range = (from: number, to: number) => {
    reads.push([from, to]);
    return Uint8Array.from({ length: to - from }, (_, i) => (from + i) % 251);
  };
  const file = inBlocks(size, range, block, most, blocks, kept, 0) as RandomAccess;
  const read = (position: number, length: number) => {
    const into = new Uint8Array(length);
    const done = file.read(into, 0, length, position);
    return into.subarray(0, done);
  };
  return { read, reads, blocks };
}
const expected = (position: number, length: number) => Uint8Array.from({ length }, (_, i) => (position + i) % 251);

describe("reading a file in blocks", () => {
  it("gives the right bytes across block edges and stops at the end of the file", () => {
    const { read } = source(1000, 64, 1, 1 << 20);
    expect(read(60, 200)).toEqual(expected(60, 200));
    expect(read(990, 50)).toEqual(expected(990, 10));
    expect(read(1000, 10)).toHaveLength(0);
  });

  it("reads a block once and then answers from memory", () => {
    const { read, reads } = source(1000, 64, 1, 1 << 20);
    read(10, 20);
    read(30, 20);
    expect(reads).toEqual([[0, 64]]);
  });

  it("reads further ahead each time it is reading on, up to the limit", () => {
    const { read, reads } = source(100_000, 100, 16, 1 << 20);
    read(0, 3000);
    // One block, then four, then sixteen, then sixteen: never more than the limit.
    expect(reads.map(([from, to]) => (to - from) / 100)).toEqual([1, 4, 16, 16]);
    expect(read(0, 3000)).toEqual(expected(0, 3000));
  });

  it("starts small again after a jump", () => {
    const { read, reads } = source(100_000, 100, 16, 1 << 20);
    read(0, 500);
    read(50_000, 50);
    expect(reads.at(-1)).toEqual([50_000, 50_100]);
  });

  it("forgets the blocks used longest ago when it holds too much", () => {
    const { read, reads, blocks } = source(10_000, 100, 1, 300);
    for (const at of [0, 100, 200, 300]) read(at, 1);
    expect([...blocks.keys()]).toEqual([1, 2, 3]);
    read(0, 1);
    expect(reads).toHaveLength(5);
  });

  it("uses blocks it is given and does not read them again", () => {
    const given = new Map([[5, expected(500, 100)]]);
    const { read, reads } = source(10_000, 100, 1, 1 << 20, given);
    expect(read(520, 10)).toEqual(expected(520, 10));
    expect(reads).toHaveLength(0);
  });
});
