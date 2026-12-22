/// Reading a large file a block at a time, for the engine's workers.
import type { RandomAccess } from "./revisions";

/** Files up to this size are read into memory whole; larger ones are read from disk as needed. */
export const IN_MEMORY_LIMIT = 48 * 1024 * 1024;
/** How much of a large file is kept in memory, in the pieces it was read in. */
const KEPT = 64 << 20;

/**
 * A file of `size` bytes that `range` can read any part of, synchronously
 * as MuPDF needs (which only a worker may do). A small file is read whole.
 * MuPDF asks a large one for many small pieces; reading whole blocks and
 * keeping the most recent ones makes that cheap.
 */
export function inBlocks(
  size: number,
  range: (from: number, to: number) => Uint8Array,
  /** Bytes read at a time. */
  BLOCK = 1 << 20,
  /**
   * For sources where each read is costly whatever its size: the most blocks
   * to read at once. Reading on from where the last read ended takes four
   * times as many blocks as that one did, up to this.
   */
  most = 1,
  /** Blocks already in hand. */
  blocks = new Map<number, Uint8Array>(),
  /** Bytes kept. */
  kept = KEPT,
  /** Files up to this size are read whole. */
  whole = IN_MEMORY_LIMIT,
): Uint8Array | RandomAccess {
  if (size <= whole) return range(0, size);
  const keep = (n: number, data: Uint8Array) => {
    blocks.delete(n);
    blocks.set(n, data);
    if (blocks.size > kept / BLOCK) blocks.delete(blocks.keys().next().value!);
  };
  /** The block after the last run read, and that run's length. */
  let [next, length] = [-1, 1];
  const block = (n: number) => {
    let data = blocks.get(n);
    if (!data) {
      length = n === next ? Math.min(most, length * 4) : 1;
      const run = range(n * BLOCK, Math.min(size, (n + length) * BLOCK));
      for (let i = length - 1; i > 0; i--) {
        if (i * BLOCK < run.length && !blocks.has(n + i)) keep(n + i, run.subarray(i * BLOCK, (i + 1) * BLOCK));
      }
      next = n + length;
      data = run.subarray(0, BLOCK);
    }
    keep(n, data);
    return data;
  };
  return {
    size,
    read(into, offset, length, position) {
      let done = 0;
      while (done < length && position + done < size) {
        const at = position + done;
        const data = block(Math.floor(at / BLOCK));
        const from = at % BLOCK;
        const n = Math.min(length - done, data.length - from);
        if (n <= 0) break;
        into.set(data.subarray(from, from + n), offset + done);
        done += n;
      }
      return done;
    },
  };
}
