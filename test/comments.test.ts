/// Comments for the review panel, and the replies to them.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createEngine } from "../src/engine/engine";
import type { AnnotSpec, EngineApi } from "../src/engine/types";
import { mupdf, openFixture, validatePdf } from "./helpers";

const square = (x: number): AnnotSpec => ({ type: "Square", rect: [x, 300, x + 40, 340], color: [1, 0, 0], width: 1 });
const reopen = (bytes: Uint8Array) => {
  const engine = createEngine(mupdf);
  engine.open(bytes);
  return engine;
};
/** The sample with two squares on its first page. */
function withSquares() {
  const { engine } = openFixture("sample.pdf");
  engine.setAuthor("Ada");
  engine.addAnnotation(0, square(100));
  engine.addAnnotation(0, square(200));
  const [first, second] = engine.getAnnotations(0).map((a) => a.id);
  return { engine, first, second };
}
const threads = (engine: EngineApi, page = 0) => (engine.comments(page, 1)[0]?.comments ?? []).map((c) => c.replies.map((r) => r.text));
const lastReply = (engine: EngineApi) => engine.comments(0, 1)[0].comments.flatMap((c) => c.replies).reduce((a, b) => (b.id > a.id ? b : a)).id;
/** The document as MuPDF has it, to write things into that the engine does not. */
const raw = (engine: EngineApi) => mupdf.Document.openDocument(engine.save().bytes!, "application/pdf").asPDF()!;

describe("comments", () => {
  it("lists the pages that have some, within the pages asked for", () => {
    const { engine } = withSquares();
    engine.addAnnotation(3, square(100));
    expect(engine.comments(0, 6).map((p) => [p.page, p.comments.length])).toEqual([[0, 2], [3, 1]]);
    expect(engine.comments(1, 2)).toEqual([]);
    expect(engine.comments(3, 500).map((p) => p.page)).toEqual([3]);
    expect(engine.comments(6, 5)).toEqual([]);
    const { replies, ...info } = engine.comments(3, 1)[0].comments[0];
    expect(replies).toEqual([]);
    expect(info).toEqual(engine.getAnnotations(3)[0]);
  });

  it("leaves out form fields, links and pop-ups", () => {
    const form = openFixture("form.pdf").engine;
    expect(form.getFields(0).length).toBeGreaterThan(0);
    expect(form.comments(0, 1)).toEqual([]);
    form.addAnnotation(0, { type: "Text", at: [300, 300], text: "A note", color: [1, 1, 0] });
    expect(form.comments(0, 1)[0].comments.map((c) => c.type)).toEqual(["Text"]);
    const linked = openFixture("tier1.pdf");
    const pages = linked.info.pages.map((_, i) => i);
    expect(pages.some((i) => linked.engine.links(i).length > 0)).toBe(true);
    expect(linked.engine.comments(0, pages.length).flatMap((p) => p.comments).some((c) => c.type === "Link")).toBe(false);
  });
});

describe("replies", () => {
  it("are listed under what they answer, at any depth, oldest first", () => {
    const { engine, first, second } = withSquares();
    engine.addReply(0, first, "one");
    engine.setAuthor("Bob");
    engine.addReply(0, lastReply(engine), "answer to one");
    engine.addReply(0, lastReply(engine), "deeper");
    engine.addReply(0, second, "elsewhere");
    engine.addReply(0, first, "two");
    const want = [["one", "answer to one", "deeper", "two"], ["elsewhere"]];
    expect(threads(engine)).toEqual(want);
    expect(engine.comments(0, 1)[0].comments[0].replies.map((r) => r.author)).toEqual(["Ada", "Bob", "Bob", "Bob"]);
    expect(engine.getAnnotations(0).map((a) => a.id)).toEqual([first, second]);

    const saved = engine.save().bytes!;
    validatePdf(saved);
    expect(threads(reopen(saved))).toEqual(want);
    expect(reopen(saved).getAnnotations(0)).toHaveLength(2);
  });

  it("go by their dates, not their order in the file", () => {
    const { engine, first } = withSquares();
    for (const text of ["undated", "late", "early"]) engine.addReply(0, first, text);
    const doc = raw(engine);
    const annots = doc.findPage(0).get("Annots");
    for (let i = 0; i < annots.length; i++) {
      const text = annots.get(i).get("Contents");
      const day = { late: "20240301", early: "20240201" }[text.isString() ? text.asString() : ""];
      if (day) annots.get(i).put("CreationDate", doc.newString(`D:${day}120000Z`));
      else for (const key of ["CreationDate", "M"]) annots.get(i).delete(key);
    }
    const again = reopen(doc.saveToBuffer("").asUint8Array().slice());
    expect(threads(again)[0]).toEqual(["early", "late", "undated"]);
    const { created, modified } = again.comments(0, 1)[0].comments[0].replies[2];
    expect([created, modified]).toEqual([null, null]);
  });

  it("are written hidden, as answers to their comment", () => {
    const { engine, first } = withSquares();
    const before = new Uint8Array(engine.renderPage(0, 1).pixels!);
    engine.addReply(0, first, "not to be seen");
    expect(Buffer.compare(new Uint8Array(engine.renderPage(0, 1).pixels!), before)).toBe(0);
    const annots = raw(engine).findPage(0).get("Annots");
    const reply = annots.get(2);
    expect(reply.get("Subtype").asName()).toBe("Text");
    expect(reply.get("IRT").asIndirect()).toBe(annots.get(0).asIndirect());
    expect(reply.get("RT").asName()).toBe("R");
    // Hidden, print, no zoom, no rotate.
    expect(reply.get("F").asNumber()).toBe(30);
    // Nor do they appear when everything is made part of the page.
    engine.flatten();
    expect(Buffer.compare(new Uint8Array(engine.renderPage(0, 1).pixels!), before)).toBe(0);
  });

  it("can be changed and deleted, each as one undo step", () => {
    const { engine, first } = withSquares();
    engine.addReply(0, first, "one");
    const one = lastReply(engine);
    engine.addReply(0, one, "answer to one");
    engine.updateReply(0, one, "changed");
    expect(threads(engine)[0]).toEqual(["changed", "answer to one"]);
    engine.deleteReply(0, one);
    // What was said in answer is not lost with it.
    expect(threads(engine)[0]).toEqual(["answer to one"]);
    validatePdf(engine.save().bytes!);
    engine.undo();
    engine.undo();
    expect(threads(engine)[0]).toEqual(["one", "answer to one"]);
    engine.undo();
    engine.undo();
    expect(threads(engine)[0]).toEqual([]);
  });

  it("go with their comment when it is deleted, and only they do", () => {
    const { engine, first, second } = withSquares();
    engine.addReply(0, first, "one");
    engine.addReply(0, lastReply(engine), "two");
    engine.addReply(0, second, "stays");
    engine.deleteAnnotation(0, first);
    expect(threads(engine)).toEqual([["stays"]]);
    // The other square, its reply, and that reply's pop-up.
    expect(raw(engine).findPage(0).get("Annots").length).toBe(3);
    engine.undo();
    expect(threads(engine)).toEqual([["one", "two"], ["stays"]]);
  });

  it("to half of a replacement go with both halves", () => {
    const { engine } = openFixture("sample.pdf");
    engine.addAnnotation(0, { type: "Replace", quads: [[72, 300, 200, 300, 72, 315, 200, 315]], text: "new", color: [1, 0, 0] });
    const [strike, caret] = engine.getAnnotations(0);
    engine.addReply(0, caret.id, "why?");
    engine.addReply(0, strike.id, "because");
    // One comment for the two marks: the caret, which holds the new text. Replies to either half are its replies.
    expect(engine.comments(0, 1)[0].comments.map((c) => [c.type, c.contents, c.replyTo, c.replies.map((r) => r.text)])).toEqual([["Caret", "new", null, ["why?", "because"]]]);
    engine.deleteAnnotation(0, strike.id);
    expect(raw(engine).findPage(0).get("Annots").length).toBe(0);
  });

  it("refuses ids that are not replies, or are gone", () => {
    const { engine, first } = withSquares();
    expect(() => engine.updateReply(0, first, "x")).toThrow("no longer exists");
    expect(() => engine.deleteReply(0, first)).toThrow("no longer exists");
    expect(() => engine.addReply(0, 99999, "x")).toThrow("no longer exists");
    expect(threads(engine)).toEqual([[], []]);
  });

  it("that answer nothing on the page are comments of their own", () => {
    const { engine, first } = withSquares();
    engine.addReply(0, first, "lost");
    engine.addReply(0, first, "a");
    engine.addReply(0, first, "b");
    const doc = raw(engine);
    const annots = doc.findPage(0).get("Annots");
    const texts = Array.from({ length: annots.length }, (_, i) => annots.get(i)).filter((a) => a.get("Subtype").asName() === "Text");
    // One answers the page itself, and two answer only each other.
    texts[0].put("IRT", doc.findPage(0));
    texts[1].put("IRT", texts[2]);
    texts[2].put("IRT", texts[1]);
    const again = reopen(doc.saveToBuffer("").asUint8Array().slice());
    expect(threads(again)).toEqual([[], [], [], [], []]);
    expect(again.getAnnotations(0)).toHaveLength(5);
    // And a circle can be deleted.
    again.deleteAnnotation(0, again.getAnnotations(0)[3].id);
    expect(again.getAnnotations(0)).toHaveLength(3);
  });
});

/** Made by `npm run bench:corpus`, and not kept in the repository; a worktree finds the main checkout's. */
const root = path.resolve(import.meta.dirname, "..");
const long = [root, path.resolve(root, "../../..")].map((dir) => path.join(dir, "bench/corpus/text-5000.pdf")).find((file) => fs.existsSync(file));

describe.skipIf(!long)("a document of 5,000 pages", () => {
  it("is gone through quickly", () => {
    const engine = reopen(new Uint8Array(fs.readFileSync(long!)));
    const pages = [0, 1234, 2500, 4999];
    for (const page of pages) engine.addAnnotation(page, square(100));
    const start = performance.now();
    const found = [];
    for (let from = 0; from < 5000; from += 100) found.push(...engine.comments(from, 100));
    const took = performance.now() - start;
    expect(found.map((p) => p.page)).toEqual(pages);
    // Some tens of milliseconds; loading every page would take seconds.
    expect(took).toBeLessThan(1000);
  });
});
