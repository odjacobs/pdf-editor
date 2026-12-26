import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { crc32, deflateRaw, zip } from "../src/engine/zip";
import { fixture, unzip } from "./helpers";

const text = (s: string) => new TextEncoder().encode(s);

describe("compression", () => {
  it("gives the checksum ZIP wants", () => {
    expect(crc32(text("123456789"))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array())).toBe(0);
  });

  it("packs data so that any reader unpacks it to the same bytes", () => {
    const noise = new Uint8Array(70_000);
    let seed = 7;
    for (let i = 0; i < noise.length; i++) noise[i] = (seed = (seed * 1103515245 + 12345) >>> 0) >>> 24;
    const cases = [new Uint8Array(), text("a"), text("ab"), text("abcabcabcabcabcabc"), new Uint8Array(100_000), text("<w:p><w:r><w:t>words</w:t></w:r></w:p>".repeat(3000)), noise, fixture("tier1.pdf")];
    for (const data of cases) {
      const packed = deflateRaw(data);
      expect(Buffer.compare(zlib.inflateRawSync(packed), data)).toBe(0);
    }
    // Repeats are found, far apart as well as near.
    expect(deflateRaw(new Uint8Array(100_000)).length).toBeLessThan(700);
    expect(deflateRaw(text("<w:p><w:r><w:t>words</w:t></w:r></w:p>".repeat(3000))).length).toBeLessThan(3000);
    const far = new Uint8Array(60_000);
    far.set(noise.subarray(0, 30_000));
    far.set(noise.subarray(0, 30_000), 30_000);
    expect(deflateRaw(far).length).toBeLessThan(36_000);
  });
});

describe("archives", () => {
  const entries = [
    { name: "[Content_Types].xml", data: "<Types/>".repeat(50) },
    { name: "word/document.xml", data: "<w:document>é ✓ 語</w:document>" },
    { name: "word/media/image1.png", data: new Uint8Array([1, 2, 3, 4, 5]), stored: true },
    { name: "empty.txt", data: "" },
  ];

  it("holds what was put in, under the names given", () => {
    const made = unzip(zip(entries));
    expect([...made.keys()]).toEqual(entries.map((e) => e.name));
    expect(new TextDecoder().decode(made.get("word/document.xml"))).toBe("<w:document>é ✓ 語</w:document>");
    expect([...made.get("word/media/image1.png")!]).toEqual([1, 2, 3, 4, 5]);
    // The same content gives the same file.
    expect(Buffer.compare(zip(entries), zip(entries))).toBe(0);
  });

  it("is read by the system's own unzip", () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "pdfed-zip-"));
    try {
      fs.writeFileSync(path.join(folder, "a.zip"), zip(entries));
      let listing: string;
      try {
        listing = execFileSync("unzip", ["-t", path.join(folder, "a.zip")], { encoding: "utf8" });
      } catch (err) {
        // No such program on this system: nothing to check with.
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
        throw err;
      }
      expect(listing).toContain("No errors detected");
    } finally {
      fs.rmSync(folder, { recursive: true });
    }
  });
});
