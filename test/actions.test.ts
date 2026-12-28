import { describe, expect, it } from "vitest";
import { createEngine } from "../src/engine/engine";
import type { EngineApi, EngineMethod, OcrInput } from "../src/engine/types";
import { actionProblem, BUILT_IN, copyAction, exportActions, importActions, newAction, newStep } from "../src/actions/actions";
import { logCsv, logText } from "../src/actions/log";
import { choosePages, pagesProblem } from "../src/actions/pages";
import { resultName, runOnFiles, runOnOpen, type BatchInput, type RunHost, type Sink } from "../src/actions/runner";
import { defaults, STEPS, stepKind } from "../src/actions/steps";
import type { Action, ActionEngine, Settings, Step } from "../src/actions/types";
import { fixture, makePdf, mupdf, officeParts, t, validatePdf } from "./helpers";

/** The engine itself in the place of one in a worker. */
function direct(engine: EngineApi = createEngine(mupdf)): ActionEngine {
  return {
    async call(method: EngineMethod, ...args: unknown[]) {
      return structuredClone((engine[method] as (...a: unknown[]) => unknown)(...args)) as never;
    },
    dispose: () => engine.close(),
  };
}

/** A reader that finds the word "SCANNED" at the top of every page it is given. */
const openReader: RunHost["openReader"] = async () => ({
  read: async (input: OcrInput) => ({
    page: input.page,
    lines: [{ size: 12, words: [{ text: "SCANNED", box: [72, 60, 150, 74] as [number, number, number, number], baseline: [72, 72, 150, 72] as [number, number, number, number], confidence: 90 }] }],
  }),
  close: async () => {},
});

const host = (more: Partial<RunHost> = {}): RunHost => ({ newEngine: () => direct(), openReader, dateText: "1/2/2026", ...more });

function collect() {
  const files = new Map<string, Uint8Array>();
  const put = async (name: string, bytes: Uint8Array) => {
    files.set(name, bytes);
    return name;
  };
  const sink: Sink = { result: (_input, name, bytes) => put(name, bytes), extra: (_input, name, bytes) => put(name, bytes) };
  return { files, sink };
}

const input = (name: string, bytes: Uint8Array): BatchInput => ({ name, read: async () => bytes });
const pages = (count: number, word: string) => makePdf(Array.from({ length: count }, (_, i) => t("F1", 14, 72, 200, `${word} page ${i + 1}`)));

/** A page that is only a picture, as a scanner makes. */
function scan(): Uint8Array {
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 612, 792], false);
  pixmap.clear(230);
  return createEngine(mupdf).pdfFromImages([{ bytes: pixmap.asPNG() }], { page: { width: 612, height: 792 } });
}

const action = (steps: Step[], more: Partial<Action> = {}): Action => ({ ...newAction("Test"), steps, ...more });
const step = (type: string, settings: Settings = {}) => newStep(type, settings);

/** Run steps on one file and give what was written and the log. */
async function one(steps: Step[], bytes: Uint8Array = fixture("sample.pdf"), more: Partial<RunHost> = {}) {
  const { files, sink } = collect();
  const [log] = await runOnFiles(action(steps), [input("doc.pdf", bytes)], host(more), sink);
  return { log, files, result: files.get("doc (done).pdf") };
}

/** As `one`, for steps that must work: the written document, checked, with an engine that has it open. */
async function done(steps: Step[], bytes?: Uint8Array, more?: Partial<RunHost>, password?: string) {
  const run = await one(steps, bytes, more);
  expect(run.log.error).toBeUndefined();
  expect(run.log.status).toBe("done");
  expect(run.result).toBeDefined();
  const checked = validatePdf(run.result!, password);
  const engine = createEngine(mupdf);
  const info = engine.open(run.result!, password);
  return { ...run, ...checked, engine, info };
}

describe("page choices", () => {
  it("reads ranges, open ends and last, leaving out what a document does not have", () => {
    expect(choosePages("", 3)).toEqual([0, 1, 2]);
    expect(choosePages("1, 3-4, last", 6)).toEqual([0, 2, 3, 5]);
    expect(choosePages("5-", 6)).toEqual([4, 5]);
    expect(choosePages("9-12", 6)).toEqual([]);
    expect(pagesProblem("2-x")).toContain("2-x");
    expect(pagesProblem("0")).not.toBeNull();
  });
});

describe("each step", () => {
  it("rotates pages", async () => {
    const out = await done([step("rotate", { angle: "90", pages: "1" })]);
    expect([out.info.pages[0].width, out.info.pages[0].height]).toEqual([792, 612]);
    expect(out.info.pages[1].width).toBe(612);
  });

  it("deletes pages, and refuses to delete them all", async () => {
    expect((await done([step("deletePages", { pages: "2-3" })])).pages).toBe(4);
    const all = await one([step("deletePages", { pages: "1-" })]);
    expect(all.log).toMatchObject({ status: "failed" });
    expect(all.log.error).toContain("cannot delete all pages");
    expect(all.files.size).toBe(0);
  });

  it("inserts a PDF at the start or the end", async () => {
    const files = { "0.file": { name: "cover.pdf", bytes: pages(1, "Cover") } };
    const start = await done([step("insertPdf")], pages(2, "Body"), { answers: { files } });
    expect(start.text[0]).toContain("Cover page 1");
    const end = await done([step("insertPdf", { at: "end" })], pages(2, "Body"), { answers: { files } });
    expect(end.text[2]).toContain("Cover page 1");
  });

  it("crops and resizes", async () => {
    const out = await done([step("crop", { left: 36, right: 36, pages: "1" }), step("resize", { size: "A5", pages: "2" })]);
    expect(out.info.pages[0].width).toBe(540);
    expect(out.info.pages[1].width).toBeCloseTo(419.5, 0);
  });

  it("numbers pages", async () => {
    const out = await done([step("pageLabels", { style: "roman", prefix: "A-", fromPage: 3 })]);
    expect(out.engine.pageLabels(0, 4)).toEqual(["1", "2", "A-i", "A-ii"]);
  });

  it("adds a header, footer, watermark and background", async () => {
    const out = await done([
      step("headerFooter", { headerLeft: "<<file>>", footerCenter: "Page <<n>> of <<N>> <<date>>" }),
      step("watermark", { text: "SECRET" }),
      step("background", { color: [0.9, 0.9, 1] }),
    ]);
    expect(out.text[1]).toContain("doc.pdf");
    expect(out.text[1]).toContain("Page 2 of 6 1/2/2026");
    expect(out.text[0]).toContain("SECRET");
    expect(out.engine.stamped().background).not.toBeNull();
  });

  it("takes a picture kept in the action as a watermark", async () => {
    const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 20, 10], false);
    pixmap.clear(128);
    const picture = Buffer.from(pixmap.asPNG()).toString("base64");
    const out = await done([step("watermark", { kind: "picture", picture })]);
    expect(out.engine.stamped().watermark?.content).toHaveProperty("image");
  });

  it("flattens comments and fields", async () => {
    const out = await done([step("flatten")], fixture("form.pdf"));
    expect(out.engine.allFields()).toEqual([]);
  });

  it("resets, exports and imports form data", async () => {
    const source = createEngine(mupdf);
    source.open(fixture("form.pdf"));
    const field = source.getFields(0).find((f) => f.kind === "text" && !f.readOnly)!;
    source.setFieldValue(0, field.id, "Filled here");
    const filled = source.save().bytes!;

    const exported = await one([step("exportFormData", { format: "json" })], filled);
    const data = exported.files.get("doc data.json")!;
    expect(new TextDecoder().decode(data)).toContain("Filled here");
    // Nothing was changed, so the document itself is not written again.
    expect(exported.result).toBeUndefined();

    const reset = await done([step("resetForm")], filled);
    expect(reset.engine.formDataSummary().flatMap((f) => f.values)).not.toContain("Filled here");
    const imported = await done([step("importFormData")], fixture("form.pdf"), { answers: { files: { "0.file": { name: "data.json", bytes: data } } } });
    expect(imported.engine.formDataSummary().flatMap((f) => f.values)).toContain("Filled here");

    const nothing = await one([step("importFormData")], fixture("sample.pdf"), { answers: { files: { "0.file": { name: "data.json", bytes: data } } } });
    expect(nothing.log.status).toBe("done");
    expect(nothing.log.warnings[0]).toContain("No field was filled in");
  });

  it("exports and imports comments", async () => {
    const source = createEngine(mupdf);
    source.open(fixture("sample.pdf"));
    source.addAnnotation(0, { type: "Text", at: [100, 100], text: "Check this", color: [1, 1, 0] });
    const exported = await one([step("exportComments")], source.save().bytes!);
    const data = exported.files.get("doc comments.xfdf")!;
    const out = await done([step("importComments")], fixture("sample.pdf"), { answers: { files: { "0.file": { name: "c.xfdf", bytes: data } } } });
    expect(out.engine.getAnnotations(0).map((a) => a.contents)).toContain("Check this");
  });

  it("removes hidden information, and says when there is none", async () => {
    const titled = createEngine(mupdf);
    titled.open(fixture("sample.pdf"));
    titled.addAnnotation(0, { type: "Text", at: [100, 100], text: "Hidden note", color: [1, 1, 0] });
    const out = await done([step("removeHidden", { kinds: ["comments"] })], titled.save().bytes!);
    expect(out.engine.getAnnotations(0)).toEqual([]);
    const none = await one([step("removeHidden", { kinds: ["attachments"] })]);
    expect(none.log.done[0]).toContain("no data of these types");
  });

  it("applies redaction marks and finds and redacts", async () => {
    const bytes = makePdf([t("F1", 12, 72, 100, "Mail ann@example.com today") + t("F1", 12, 72, 130, "Project Falcon stays secret")]);
    const out = await done([step("findRedact", { patterns: ["email"], words: "Falcon" })], bytes);
    expect(out.text[0]).not.toContain("ann@example.com");
    expect(out.text[0]).not.toContain("Falcon");
    expect(out.text[0]).toContain("stays secret");

    const marked = await done([step("findRedact", { patterns: ["email"], apply: false })], bytes);
    expect(marked.engine.redactMarks()).toHaveLength(1);
    const applied = await done([step("applyRedactions")], marked.result);
    expect(applied.text[0]).not.toContain("ann@example.com");
  });

  it("protects with passwords asked at run time, and removes protection", async () => {
    const passwords = { "0.open": "open-me", "0.permissions": "owner" };
    const protect = step("protect", { requireOpen: true });
    const out = await one([protect], fixture("sample.pdf"), { answers: { passwords } });
    expect(out.log.status).toBe("done");
    expect(() => createEngine(mupdf).open(out.result!)).toThrow("PASSWORD_REQUIRED");
    validatePdf(out.result!, "open-me");

    const plain = await done([step("unprotect")], out.result, { answers: { passwords: { "0.password": "owner" } } });
    expect(plain.engine.security().encrypted).toBe(false);

    const without = await one([protect]);
    expect(without.log.status).toBe("failed");
    expect(without.log.error).toContain("password");
    // The action never holds a password.
    expect(JSON.stringify(action([protect]))).not.toContain("open-me");
  });

  it("reduces the file size", async () => {
    const out = await done([step("optimize", { metadata: true })]);
    expect(out.pages).toBe(6);
  });

  it("converts to PDF/A, and records a refusal without failing", async () => {
    const out = await done([step("standard")]);
    expect(out.engine.checkStandard("PDF/A-2b").claimed).toBe("PDF/A-2b");

    const refused = await one([step("standard", { standard: "PDF/X-1a" })], fixture("form.pdf"));
    expect(refused.log.warnings.join()).toContain("Not converted to PDF/X-1a");
    expect(refused.log.status).toBe("done");
    const fatal = await one([step("standard", { standard: "PDF/X-1a", mustConvert: true })], fixture("form.pdf"));
    expect(fatal.log.status).toBe("failed");
  });

  it("recognizes text with the reader it is given", async () => {
    const out = await done([step("ocr")], scan());
    expect(out.text[0]).toContain("SCANNED");
    const none = await one([step("ocr")]);
    expect(none.log.done[0]).toContain("already has text");
  });

  it("exports pictures, text and Office files", async () => {
    const out = await one([
      step("export", { format: "png", dpi: 36, pages: "1-2" }),
      step("export", { format: "text" }),
      step("export", { format: "word" }),
      step("export", { format: "powerpoint", pages: "1" }),
    ]);
    expect(out.log.status).toBe("done");
    expect([...out.files.keys()]).toEqual(["doc page 1.png", "doc page 2.png", "doc.txt", "doc.docx", "doc.pptx"]);
    expect([...officeParts(out.files.get("doc.docx")!).keys()]).toContain("word/document.xml");
    const table = await one([step("export", { format: "excel" })], fixture("tier1.pdf"));
    // Excel needs tables; either a workbook is made or the step says why not.
    if (table.log.status === "done") officeParts(table.files.get("doc.xlsx")!);
    else expect(table.log.error).toContain("The program found no tables");
  });

  it("splits into files", async () => {
    const out = await one([step("split", { by: "count", pages: 4 })]);
    expect(out.files.size).toBe(2);
    expect([...out.files.values()].map((bytes) => validatePdf(bytes).pages)).toEqual([4, 2]);
  });

  it("gives every step settings it can summarize", () => {
    for (const kind of STEPS) expect(typeof kind.summary(defaults(kind))).toBe("string");
    expect(new Set(STEPS.map((k) => k.type)).size).toBe(STEPS.length);
  });
});

describe("running on many files", () => {
  const bates = action(
    [step("rotate", { angle: "180" }), step("headerFooter", { footerRight: "<<bates>>", bates: true, batesPrefix: "X", batesDigits: 4, batesStart: 7 })],
    { output: { to: "folder", prefix: "", suffix: "-b" } },
  );

  it("carries Bates numbers from one file to the next, past a failing one", async () => {
    const { files, sink } = collect();
    const seen: string[] = [];
    const logs = await runOnFiles(
      bates,
      [input("a.pdf", pages(2, "A")), input("broken.pdf", new TextEncoder().encode("not a PDF")), input("c.pdf", pages(3, "C"))],
      host({ progress: (p) => seen.push(`${p.file + 1}/${p.files} ${p.stepLabel}`) }),
      sink,
    );
    expect(logs.map((l) => l.status)).toEqual(["done", "failed", "done"]);
    expect([...files.keys()]).toEqual(["a-b.pdf", "c-b.pdf"]);
    const a = validatePdf(files.get("a-b.pdf")!);
    const c = validatePdf(files.get("c-b.pdf")!);
    expect(a.text.join()).toContain("X0007");
    expect(a.text[1]).toContain("X0008");
    expect(c.text[0]).toContain("X0009");
    expect(c.text[2]).toContain("X0011");
    expect(seen).toContain("3/3 Header and footer");
    expect(logs[2].done[1]).toContain("X0009 to X0011");
  });

  it("does not use up numbers on a file that fails after the step", async () => {
    const { files, sink } = collect();
    const steps = [...bates.steps, step("deletePages", { pages: "1" })];
    const logs = await runOnFiles({ ...bates, steps }, [input("one.pdf", pages(1, "One")), input("two.pdf", pages(2, "Two"))], host(), sink);
    expect(logs.map((l) => l.status)).toEqual(["failed", "done"]);
    expect(validatePdf(files.get("two-b.pdf")!).text[0]).toContain("X0008");
  });

  it("stops at a failure when told to, and when asked to stop", async () => {
    const inputs = [input("bad.pdf", new Uint8Array([1, 2, 3])), input("b.pdf", pages(1, "B"))];
    const stopping = await runOnFiles({ ...bates, onFailure: "stop" }, inputs, host(), collect().sink);
    expect(stopping.map((l) => l.status)).toEqual(["failed", "skipped"]);

    let stop = false;
    const run = collect();
    const logs = await runOnFiles(bates, [input("a.pdf", pages(1, "A")), input("b.pdf", pages(1, "B"))], host({ stopped: () => stop, progress: (p) => (stop = p.stepLabel !== "Opening") }), run.sink);
    expect(logs.map((l) => l.status)).toEqual(["stopped", "skipped"]);
    expect(run.files.size).toBe(0);
  });

  const locked = () => input("locked.pdf", fixture("locked.pdf"));

  it("asks once for the password of protected files", async () => {
    let asked = 0;
    const run = collect();
    const logs = await runOnFiles(
      action([step("rotate")]),
      [locked(), locked()],
      host({
        askPassword: async () => {
          asked++;
          return "test";
        },
      }),
      run.sink,
    );
    expect(logs.map((l) => l.status)).toEqual(["done", "done"]);
    expect(asked).toBe(1);
    validatePdf(run.files.get("locked (done).pdf")!, "test");
  });

  it("skips or stops at a protected file when told to", async () => {
    const inputs = [locked(), input("b.pdf", pages(1, "B"))];
    const skipped = await runOnFiles(action([step("rotate")], { protectedFiles: "skip" }), inputs, host(), collect().sink);
    expect(skipped.map((l) => l.status)).toEqual(["skipped", "done"]);
    const stopped = await runOnFiles(action([step("rotate")], { protectedFiles: "stop" }), inputs, host(), collect().sink);
    expect(stopped.map((l) => l.status)).toEqual(["failed", "skipped"]);
    const wrong = await runOnFiles(action([step("rotate")]), inputs, host({ askPassword: async () => "nope" }), collect().sink);
    expect(wrong[0].error).toContain("does not open this file");
  });

  it("runs each built-in action", async () => {
    const passwords = { "2.permissions": "owner" };
    for (const builtIn of BUILT_IN) {
      expect(actionProblem(builtIn)).toBeNull();
      const run = collect();
      const logs = await runOnFiles(builtIn, [input("s.pdf", fixture("sample.pdf")), input("scan.pdf", scan())], host({ answers: { passwords } }), run.sink);
      expect(logs.map((l) => `${builtIn.name}: ${l.status} ${l.error ?? ""}`)).toEqual([`${builtIn.name}: done `, `${builtIn.name}: done `]);
      for (const bytes of run.files.values()) validatePdf(bytes);
    }
  }, 60_000);

  it("writes a log as text and as CSV", async () => {
    const logs = await runOnFiles(bates, [input("=a,b.pdf", pages(1, "A"))], host(), collect().sink);
    expect(logText("Test", logs)).toContain("1 of 1 done");
    expect(logCsv(logs).split("\r\n")[1].startsWith('"\'=a,b.pdf",Done')).toBe(true);
  });

  it("names results after the rule", () => {
    expect(resultName("a.PDF", { to: "same", prefix: "x", suffix: "y" })).toBe("a.PDF");
    expect(resultName("a.PDF", { to: "beside", prefix: "new ", suffix: " 2" })).toBe("new a 2.pdf");
  });
});

describe("running on the open document", () => {
  it("makes ordinary edits that can be undone", async () => {
    const engine = createEngine(mupdf);
    engine.open(fixture("sample.pdf"));
    const run = collect();
    const { log, info } = await runOnOpen(action([step("rotate", { pages: "1" }), step("deletePages", { pages: "last" })]), direct(engine), "sample.pdf", host(), run.sink);
    expect(log.status).toBe("done");
    expect(info?.pages).toHaveLength(5);
    expect(run.files.size).toBe(0);
    engine.undo();
    const back = engine.undo();
    expect(back.pages).toHaveLength(6);
    expect(back.pages[0].width).toBe(612);
  });

  it("goes on in a copy once a step makes a new file", async () => {
    const engine = createEngine(mupdf);
    engine.open(fixture("sample.pdf"));
    const run = collect();
    const { log, info } = await runOnOpen(action([step("rotate"), step("optimize", { metadata: true }), step("watermark")]), direct(engine), "sample.pdf", host(), run.sink);
    expect(log.status).toBe("done");
    expect(validatePdf(run.files.get("sample (done).pdf")!).text[0]).toContain("DRAFT");
    // The open document has the rotation and not the watermark.
    expect(info?.pages[0].width).toBe(792);
    expect(engine.stamped().watermark).toBeNull();
    expect(log.warnings.join()).toContain("new copy");
  });

  it("sets protection to take effect at the next save", async () => {
    const engine = createEngine(mupdf);
    engine.open(fixture("sample.pdf"));
    await runOnOpen(action([step("protect")]), direct(engine), "sample.pdf", host({ answers: { passwords: { "0.permissions": "owner" } } }), collect().sink);
    expect(engine.security().pending).toBe(true);
  });
});

describe("saving and reading actions", () => {
  it("goes to JSON and back", () => {
    const mine = action([step("watermark", { text: "Hello" }), step("removeHidden"), step("protect")], { description: "d", protectedFiles: "skip", onFailure: "stop" });
    const [back] = importActions(exportActions([mine]));
    expect({ ...back, id: mine.id }).toEqual(mine);
    expect(back.id).not.toBe(mine.id);
    expect(importActions(exportActions(BUILT_IN))).toHaveLength(4);
  });

  it("refuses a file it cannot use, saying why", () => {
    const file = (steps: unknown) => JSON.stringify({ pdfEditorActions: 1, actions: [{ name: "Bad", steps }] });
    expect(() => importActions("{")).toThrow("not an actions file");
    expect(() => importActions('{"a":1}')).toThrow("not an actions file");
    expect(() => importActions(JSON.stringify({ pdfEditorActions: 9, actions: [] }))).toThrow("newer version");
    expect(() => importActions(file([{ type: "formatDisk", settings: {} }]))).toThrow('this version does not know the step type "formatDisk"');
    expect(() => importActions(file([{ type: "rotate", settings: { angle: "45" } }]))).toThrow('the value of "Rotation" is incorrect');
    expect(() => importActions(file([{ type: "rotate", settings: { password: "x" } }]))).toThrow("does not know");
    expect(() => importActions(file("no"))).toThrow("no list of steps");
  });

  it("copies a built-in action into one that can be changed", () => {
    const copy = copyAction(BUILT_IN[0], [`${BUILT_IN[0].name} (copy)`]);
    expect(copy.name).toBe(`${BUILT_IN[0].name} (copy 2)`);
    expect(copy.builtIn).toBeUndefined();
    copy.steps[0].settings.kinds = [];
    expect((BUILT_IN[0].steps[0].settings.kinds as string[]).length).toBeGreaterThan(0);
    expect(actionProblem(copy)).toContain("Select the data to remove");
    expect(stepKind("nothing")).toBeUndefined();
  });
});
