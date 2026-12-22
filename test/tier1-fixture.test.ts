import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createEngine } from "../src/engine/engine";
import { mupdf } from "./helpers";

/** The file the browser tests of the viewing features open: what they rely on must really be in it. */
describe("the viewing features' sample document", () => {
  const engine = createEngine(mupdf);
  engine.open(new Uint8Array(fs.readFileSync(path.join(import.meta.dirname, "..", "public", "dev", "tier1.pdf"))));

  it("has bookmarks, nested, to pages and to a web address", () => {
    const outline = engine.outline();
    expect(outline.map((o) => o.title)).toEqual(["Introduction", "Receiving", "Storage", "Picking", "Dispatch", "Index", "Example website"]);
    expect(outline[3].page).toBe(3);
    expect(outline[2].children.map((c) => c.title)).toEqual(["Cold storage", "Dry storage"]);
    expect(outline[6].uri).toBe("https://example.com/");
  });

  it("has a link to a page and a link to a web address", () => {
    const links = engine.links(0);
    expect(links.map((l) => [l.page, l.uri])).toEqual([[3, null], [null, "https://example.com/"]]);
  });

  it("has an attachment whose bytes come back", () => {
    const [file] = engine.attachments();
    expect(file.name).toBe("stock.csv");
    expect(new TextDecoder().decode(engine.attachmentBytes(file.id))).toContain("pallet,count");
  });

  it("has two layers, one hidden, and hiding the other changes the page", () => {
    expect(engine.layers().map((l) => [l.name, l.visible])).toEqual([["Notes", true], ["Grid", false]]);
    const before = new Uint8Array(engine.renderPage(0, 0.5).pixels!);
    const notes = engine.layers()[0];
    engine.setLayerVisible(notes.id, false);
    expect(new Uint8Array(engine.renderPage(0, 0.5).pixels!)).not.toEqual(before);
    // An edit and its undo load the document afresh: the layer stays hidden.
    engine.addAnnotation(1, { type: "Text", at: [100, 100], text: "n", color: [1, 1, 0] });
    expect(engine.layers()[0].visible).toBe(false);
    engine.undo();
    expect(engine.layers()[0].visible).toBe(false);
    engine.setLayerVisible(notes.id, true);
    expect(new Uint8Array(engine.renderPage(0, 0.5).pixels!)).toEqual(before);
    expect(engine.save().info.dirty).toBe(false);
  });

  it("finds text, and says what the document is", () => {
    const hits = engine.searchPages("zebra crossing", {}, 0, 6);
    expect(hits.map((h) => h.page)).toEqual([3]);
    expect(engine.searchPages("pallet", {}, 0, 6)).toHaveLength(6);
    expect(engine.properties()).toMatchObject({ title: "Warehouse handbook", author: "Test Author", pageCount: 6 });
  });
});
