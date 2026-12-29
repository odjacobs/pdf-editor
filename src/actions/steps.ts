/// The steps an action can be made of. Each is one entry of STEPS: its
/// settings (from which the editor makes the form), a one-line summary, and
/// what it does with the engine.
import { countWords } from "./words";
import { choosePages, pagesProblem } from "./pages";
import type { Field, Settings, StepContext, StepKind } from "./types";
import { standardSize, STANDARD_SIZES, type SizeName } from "../components/organize/helpers";
import type { HiddenKind, OcrPage, OptimizeOptions, PageRange, Permissions, RedactPattern, Rgb, SplitBy, Standard } from "../engine/types";

const str = (s: Settings, key: string) => s[key] as string;
const num = (s: Settings, key: string) => s[key] as number;
const yes = (s: Settings, key: string) => s[key] as boolean;
const list = (s: Settings, key: string) => s[key] as string[];
const rgb = (s: Settings, key: string) => s[key] as Rgb;

const options = (entries: Record<string, string>) => Object.entries(entries).map(([value, label]) => ({ value, label }));
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const base = (name: string) => name.replace(/\.pdf$/i, "");

const PAGES: Field = { key: "pages", label: "Pages", kind: "text", initial: "", description: "For example: 1-3, 7, 10- or last. Leave empty for all pages." };
const pagesText = (s: Settings) => (str(s, "pages").trim() ? `pages ${str(s, "pages").trim()}` : "all pages");

/** The pages a step's text chooses; none, with a warning, where the document has none of them. */
async function chosen(settings: Settings, context: StepContext): Promise<number[]> {
  const pages = choosePages(str(settings, "pages"), (await context.pages()).length);
  if (!pages.length) context.warn(`The document has no ${pagesText(settings)}`);
  return pages;
}

/** The fields of the engine's kind of page range: a run of pages, optionally odd or even ones. */
const RANGE: Field[] = [
  { key: "fromPage", label: "From page", kind: "number", initial: 1, min: 1, max: 1_000_000, whole: true },
  { key: "toPage", label: "To page", kind: "number", initial: 0, min: 0, max: 1_000_000, whole: true, description: "Type 0 for the last page." },
  { key: "subset", label: "Page subset", kind: "choice", initial: "all", options: options({ all: "All pages", odd: "Odd pages", even: "Even pages" }) },
];
async function rangeOf(settings: Settings, context: StepContext): Promise<PageRange> {
  const count = (await context.pages()).length;
  const from = num(settings, "fromPage") - 1;
  const to = Math.min(num(settings, "toPage") || count, count) - 1;
  if (from > to) throw new Error(`The document has no page ${from + 1}`);
  return { from, to, subset: str(settings, "subset") as PageRange["subset"] };
}

const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const shorten = (text: string) => (text.length > 40 ? `${text.slice(0, 39)}…` : text);

// ---- What can be removed, found and allowed -----------------------------------

const HIDDEN: Record<HiddenKind, string> = {
  metadata: "Title, author and other properties",
  attachments: "Attachments",
  bookmarks: "Bookmarks",
  comments: "Comments",
  formFields: "Form fields (their text stays on the page)",
  hiddenText: "Hidden text",
  hiddenLayers: "Layers that are turned off",
  scripts: "Scripts and actions that run automatically",
  links: "Links",
  thumbnails: "Page thumbnails",
  leftovers: "Earlier versions and other unused data",
};

const PATTERNS = { email: "Email addresses", phone: "Phone numbers", ssn: "US social security numbers", card: "Payment card numbers", date: "Dates" };

function patternsOf(s: Settings): RedactPattern[] {
  const patterns: RedactPattern[] = list(s, "patterns").map((kind) => ({ kind: kind as "email" }));
  for (const text of str(s, "words").split("\n").map((w) => w.trim()).filter(Boolean)) patterns.push({ kind: "text", text });
  if (str(s, "regex")) patterns.push({ kind: "regex", source: str(s, "regex") });
  return patterns;
}

/** The pictures settings of Reduce file size, by the names the dialog gives them. */
const PICTURES: Record<string, Pick<OptimizeOptions, "downsample" | "jpegQuality" | "bitonalTo">> = {
  keep: {},
  print: { downsample: { above: 450, to: 300 }, jpegQuality: 85, bitonalTo: 600 },
  screen: { downsample: { above: 225, to: 150 }, jpegQuality: 75, bitonalTo: 300 },
  small: { downsample: { above: 144, to: 96 }, jpegQuality: 55, bitonalTo: 200 },
};

const ALLOWED: [string, string, (keyof Permissions)[]][] = [
  ["print", "Let users print", ["print", "printHigh"]],
  ["copy", "Let users copy text and images", ["copy"]],
  ["edit", "Let users change the pages", ["edit"]],
  ["assemble", "Let users insert, delete and rotate pages", ["assemble"]],
  ["annotate", "Let users add comments", ["annotate"]],
  ["fillForms", "Let users fill in forms and sign", ["fillForms"]],
  ["accessibility", "Let screen readers read the text", ["accessibility"]],
];

const EXPORTS = { png: "PNG images", jpeg: "JPEG images", text: "plain text", word: "a Word document", excel: "an Excel workbook", powerpoint: "a PowerPoint presentation" };

const DATA_FORMATS = options({ fdf: "FDF", xfdf: "XFDF", csv: "CSV", txt: "Tab-separated text", json: "JSON" });

/** Take in a file of comments or form values; a document it has nothing for is a warning, not a failure. */
async function takeIn(context: StepContext, run: () => Promise<string>): Promise<string> {
  try {
    return await run();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!/^(No field was filled in|Nothing in that file could be added|Every field already has)/.test(message)) throw err;
    context.warn(message);
    return "nothing changed";
  }
}

function inputFile(context: StepContext, key: string) {
  const file = context.file(key);
  if (!file) throw new Error("No file is selected for this step.");
  return file;
}

// ---- The steps ----------------------------------------------------------------

export const STEPS: StepKind[] = [
  {
    type: "rotate",
    label: "Rotate pages",
    group: "Pages",
    fields: [{ key: "angle", label: "Rotation", kind: "choice", initial: "90", options: options({ "90": "90° clockwise", "270": "90° counterclockwise", "180": "180°" }) }, PAGES],
    summary: (s) => `${str(s, "angle") === "180" ? "180°" : str(s, "angle") === "270" ? "90° counterclockwise" : "90° clockwise"}, ${pagesText(s)}`,
    problem: (s) => pagesProblem(str(s, "pages")),
    async run(engine, s, context) {
      const pages = await chosen(s, context);
      if (!pages.length) return "nothing to rotate";
      context.changed(await engine.call("rotatePages", pages, Number(str(s, "angle"))));
      return `${plural(pages.length, "page")} rotated`;
    },
  },
  {
    type: "deletePages",
    label: "Delete pages",
    group: "Pages",
    fields: [{ ...PAGES, description: "For example: 1, 3-4 or last." }],
    summary: (s) => `pages ${str(s, "pages")}`,
    problem: (s) => (str(s, "pages").trim() ? pagesProblem(str(s, "pages")) : "Type the pages to delete."),
    async run(engine, s, context) {
      const pages = await chosen(s, context);
      if (!pages.length) return "nothing to delete";
      if (pages.length === (await context.pages()).length) throw new Error("This step cannot delete all pages.");
      context.changed(await engine.call("deletePages", pages));
      return `${plural(pages.length, "page")} deleted`;
    },
  },
  {
    type: "insertPdf",
    label: "Insert a PDF",
    group: "Pages",
    fields: [{ key: "at", label: "Where", kind: "choice", initial: "start", options: options({ start: "Before the first page (a cover)", end: "After the last page" }) }],
    summary: (s) => (str(s, "at") === "start" ? "a file that you select at run time, at the start" : "a file that you select at run time, at the end"),
    inputs: (s) => [
      { key: "file", kind: "file", label: str(s, "at") === "start" ? "PDF to insert at the start" : "PDF to insert at the end", accept: "application/pdf,.pdf" },
      { key: "password", kind: "password", label: "Password of that PDF, if it has one", optional: true },
    ],
    async run(engine, s, context) {
      const file = inputFile(context, "file");
      const before = (await context.pages()).length;
      const info = await engine.call("insertPdf", file.bytes, str(s, "at") === "start" ? 0 : before, context.password("password"));
      context.changed(info);
      return `${plural(info.pages.length - before, "page")} inserted from ${file.name}`;
    },
  },
  {
    type: "crop",
    label: "Crop pages",
    group: "Pages",
    fields: [
      ...(["left", "top", "right", "bottom"] as const).map((key): Field => ({ key, label: `Crop from the ${key} (points)`, kind: "number", initial: 0, min: 0, max: 14_400 })),
      PAGES,
    ],
    summary: (s) => `left ${num(s, "left")}, top ${num(s, "top")}, right ${num(s, "right")}, bottom ${num(s, "bottom")} points, ${pagesText(s)}`,
    problem: (s) => pagesProblem(str(s, "pages")),
    async run(engine, s, context) {
      const pages = await chosen(s, context);
      if (!pages.length) return "nothing to crop";
      context.changed(await engine.call("cropPages", pages, { left: num(s, "left"), top: num(s, "top"), right: num(s, "right"), bottom: num(s, "bottom") }));
      return `${plural(pages.length, "page")} cropped`;
    },
  },
  {
    type: "resize",
    label: "Change page size",
    group: "Pages",
    fields: [
      { key: "size", label: "Paper size", kind: "choice", initial: "Letter", options: [...Object.keys(STANDARD_SIZES).map((v) => ({ value: v, label: v })), { value: "custom", label: "Custom" }] },
      { key: "landscape", label: "Landscape", kind: "check", initial: false, when: (s) => s.size !== "custom" },
      { key: "width", label: "Width (points)", kind: "number", initial: 612, min: 3, max: 14_400, when: (s) => s.size === "custom" },
      { key: "height", label: "Height (points)", kind: "number", initial: 792, min: 3, max: 14_400, when: (s) => s.size === "custom" },
      { key: "scaleContent", label: "Scale the content to fit", kind: "check", initial: true },
      PAGES,
    ],
    summary: (s) => `${str(s, "size") === "custom" ? `${num(s, "width")} × ${num(s, "height")} points` : str(s, "size") + (yes(s, "landscape") ? " landscape" : "")}, ${pagesText(s)}`,
    problem: (s) => pagesProblem(str(s, "pages")),
    async run(engine, s, context) {
      const pages = await chosen(s, context);
      if (!pages.length) return "nothing to resize";
      const size =
        str(s, "size") === "custom" ? { width: num(s, "width"), height: num(s, "height") } : standardSize(str(s, "size") as SizeName, yes(s, "landscape") ? "landscape" : "portrait");
      context.changed(await engine.call("resizePages", pages, size, { scaleContent: yes(s, "scaleContent"), anchor: "center" }));
      return `${plural(pages.length, "page")} resized`;
    },
  },
  {
    type: "pageLabels",
    label: "Number pages",
    group: "Pages",
    fields: [
      {
        key: "style",
        label: "Style",
        kind: "choice",
        initial: "decimal",
        options: options({ decimal: "1, 2, 3", roman: "i, ii, iii", ROMAN: "I, II, III", letters: "a, b, c", LETTERS: "A, B, C", none: "Prefix only" }),
      },
      { key: "prefix", label: "Prefix", kind: "text", initial: "" },
      { key: "start", label: "Start at", kind: "number", initial: 1, min: 1, max: 1_000_000, whole: true },
      { key: "fromPage", label: "From page", kind: "number", initial: 1, min: 1, max: 1_000_000, whole: true },
    ],
    summary: (s) => `${str(s, "style")} from ${str(s, "prefix")}${num(s, "start")}, from page ${num(s, "fromPage")}`,
    async run(engine, s, context) {
      const from = num(s, "fromPage") - 1;
      if (from >= (await context.pages()).length) {
        context.warn(`The document has no page ${from + 1}`);
        return "nothing numbered";
      }
      const before = (await engine.call("labelRanges")).filter((r) => r.from < from);
      if (from > 0 && !before.some((r) => r.from === 0)) before.unshift({ from: 0, style: "decimal", prefix: "", start: 1 });
      const range = { from, style: str(s, "style") as "decimal", prefix: str(s, "prefix"), start: num(s, "start") };
      context.changed(await engine.call("setLabelRanges", [...before, range]));
      return "pages numbered";
    },
  },
  {
    type: "headerFooter",
    label: "Header and footer",
    group: "Add to pages",
    fields: [
      ...(["headerLeft", "headerCenter", "headerRight", "footerLeft", "footerCenter", "footerRight"] as const).map(
        (key): Field => ({ key, label: key.replace(/(header|footer)/, (m) => (m === "header" ? "Header, " : "Footer, ")).toLowerCase().replace(/^./, (c) => c.toUpperCase()), kind: "text", initial: "" }),
      ),
      { key: "size", label: "Text size", kind: "number", initial: 9, min: 1, max: 200 },
      { key: "color", label: "Color", kind: "color", initial: [0, 0, 0] },
      { key: "margin", label: "Distance from the edges (points)", kind: "number", initial: 36, min: 0, max: 1000 },
      { key: "startNumber", label: "First page number", kind: "number", initial: 1, min: 0, max: 1_000_000, whole: true },
      ...RANGE,
      {
        key: "bates",
        label: "Bates numbering",
        description: "Type <<bates>> at the location of the number. The numbers continue from one file to the next file.",
        kind: "check",
        initial: false,
      },
      { key: "batesPrefix", label: "Bates prefix", kind: "text", initial: "", when: (s) => !!s.bates },
      { key: "batesSuffix", label: "Bates suffix", kind: "text", initial: "", when: (s) => !!s.bates },
      { key: "batesStart", label: "First Bates number", kind: "number", initial: 1, min: 0, max: 999_999_999, whole: true, when: (s) => !!s.bates },
      { key: "batesDigits", label: "Digits", kind: "number", initial: 6, min: 0, max: 15, whole: true, when: (s) => !!s.bates },
    ],
    summary(s) {
      const texts = ["headerLeft", "headerCenter", "headerRight", "footerLeft", "footerCenter", "footerRight"].map((k) => str(s, k)).filter(Boolean);
      return `${shorten(texts.join(" / "))}${yes(s, "bates") ? `, Bates from ${str(s, "batesPrefix")}${num(s, "batesStart")}` : ""}`;
    },
    problem(s) {
      const texts = ["headerLeft", "headerCenter", "headerRight", "footerLeft", "footerCenter", "footerRight"].map((k) => str(s, k));
      if (!texts.some((t) => t.trim())) return "Type text in at least one of the six positions.";
      if (!yes(s, "bates") && texts.some((t) => t.includes("<<bates>>"))) return "To use <<bates>>, turn on Bates numbering.";
      return null;
    },
    async run(engine, s, context) {
      const range = await rangeOf(s, context);
      const margin = num(s, "margin");
      const slots = Object.fromEntries(
        (["headerLeft", "headerCenter", "headerRight", "footerLeft", "footerCenter", "footerRight"] as const).filter((k) => str(s, k)).map((k) => [k, str(s, k)]),
      );
      const start = yes(s, "bates") ? (context.carried("bates") ?? num(s, "batesStart")) : undefined;
      context.changed(
        await engine.call("setHeaderFooter", {
          slots,
          font: "sans",
          size: num(s, "size"),
          color: rgb(s, "color"),
          margins: { left: margin, right: margin, top: margin * (2 / 3), bottom: margin * (2 / 3) },
          range,
          startNumber: num(s, "startNumber"),
          dateText: context.dateText,
          fileName: context.fileName,
          bates: start === undefined ? undefined : { prefix: str(s, "batesPrefix"), suffix: str(s, "batesSuffix"), start, digits: num(s, "batesDigits") },
        }),
      );
      let stamped = 0;
      for (let i = range.from; i <= range.to; i++) if (range.subset === "all" || (i % 2 === 0) === (range.subset === "odd")) stamped++;
      if (start === undefined) return `added to ${plural(stamped, "page")}`;
      context.carry("bates", start + stamped);
      const written = (n: number) => str(s, "batesPrefix") + String(n).padStart(num(s, "batesDigits"), "0") + str(s, "batesSuffix");
      return `added to ${plural(stamped, "page")}, numbered ${written(start)} to ${written(start + stamped - 1)}`;
    },
  },
  {
    type: "watermark",
    label: "Watermark",
    group: "Add to pages",
    fields: [
      { key: "kind", label: "Type", kind: "choice", initial: "text", options: options({ text: "Text", picture: "An image" }) },
      { key: "text", label: "Text", kind: "text", initial: "DRAFT", when: (s) => s.kind === "text" },
      { key: "picture", label: "Image (PNG or JPEG)", kind: "picture", initial: "", when: (s) => s.kind === "picture" },
      { key: "color", label: "Color", kind: "color", initial: [0.8, 0, 0], when: (s) => s.kind === "text" },
      { key: "width", label: "Width, percent of the page", kind: "number", initial: 70, min: 1, max: 100 },
      { key: "rotation", label: "Rotation (degrees counterclockwise)", kind: "number", initial: 45, min: -360, max: 360 },
      { key: "opacity", label: "Opacity, percent", kind: "number", initial: 30, min: 1, max: 100 },
      { key: "behind", label: "Behind the page's content", kind: "check", initial: false },
      ...RANGE,
    ],
    summary: (s) => `${str(s, "kind") === "text" ? `"${shorten(str(s, "text"))}"` : "an image"}, ${num(s, "opacity")}% opaque`,
    problem: (s) => (str(s, "kind") === "text" ? (str(s, "text").trim() ? null : "Type the watermark text.") : str(s, "picture") ? null : "Select an image."),
    async run(engine, s, context) {
      context.changed(
        await engine.call("setWatermark", {
          content: str(s, "kind") === "text" ? { text: str(s, "text"), font: "sans", size: 72, color: rgb(s, "color") } : { image: fromBase64(str(s, "picture")) },
          rotation: num(s, "rotation"),
          opacity: num(s, "opacity") / 100,
          scale: num(s, "width") / 100,
          position: { x: "center", y: "center", dx: 0, dy: 0 },
          behind: yes(s, "behind"),
          range: await rangeOf(s, context),
        }),
      );
      return "watermark added";
    },
  },
  {
    type: "background",
    label: "Background",
    group: "Add to pages",
    fields: [
      { key: "kind", label: "Type", kind: "choice", initial: "color", options: options({ color: "A color", picture: "An image" }) },
      { key: "color", label: "Color", kind: "color", initial: [1, 0.98, 0.9], paper: true, when: (s) => s.kind === "color" },
      { key: "picture", label: "Image (PNG or JPEG)", kind: "picture", initial: "", when: (s) => s.kind === "picture" },
      { key: "width", label: "Width, percent of the page", kind: "number", initial: 100, min: 1, max: 100, when: (s) => s.kind === "picture" },
      { key: "opacity", label: "Opacity, percent", kind: "number", initial: 100, min: 1, max: 100 },
      ...RANGE,
    ],
    summary: (s) => `${str(s, "kind") === "color" ? "a color" : "an image"}, ${num(s, "opacity")}% opaque`,
    problem: (s) => (str(s, "kind") === "picture" && !str(s, "picture") ? "Select an image." : null),
    async run(engine, s, context) {
      context.changed(
        await engine.call("setBackground", {
          content: str(s, "kind") === "color" ? { color: rgb(s, "color") } : { image: fromBase64(str(s, "picture")) },
          opacity: num(s, "opacity") / 100,
          scale: num(s, "width") / 100,
          range: await rangeOf(s, context),
        }),
      );
      return "background added";
    },
  },
  {
    type: "flatten",
    label: "Flatten comments and fields",
    group: "Forms and comments",
    fields: [],
    summary: () => "comments and fields become page content",
    async run(engine, _s, context) {
      context.changed(await engine.call("flatten"));
      return "flattened";
    },
  },
  {
    type: "importFormData",
    label: "Import form data",
    group: "Forms and comments",
    fields: [],
    summary: () => "from a file that you select at run time",
    inputs: () => [{ key: "file", kind: "file", label: "Form data to import", accept: ".fdf,.xfdf,.csv,.txt,.json" }],
    run: (engine, _s, context) =>
      takeIn(context, async () => {
        const file = inputFile(context, "file");
        const result = await engine.call("importFormData", file.bytes, file.name);
        context.changed(result.info);
        for (const skipped of result.skipped) context.warn(skipped);
        return `${plural(result.set, "field")} filled in`;
      }),
  },
  {
    type: "exportFormData",
    label: "Export form data",
    group: "Forms and comments",
    fields: [{ key: "format", label: "Format", kind: "choice", initial: "fdf", options: DATA_FORMATS }],
    summary: (s) => `as ${str(s, "format").toUpperCase()}`,
    async run(engine, s, context) {
      const format = str(s, "format") as "fdf";
      if (!(await engine.call("formDataSummary")).length) {
        context.warn("The document has no form data.");
        return "nothing exported";
      }
      await context.output(`${base(context.fileName)} data.${format}`, await engine.call("exportFormData", format, context.fileName));
      return "form data exported";
    },
  },
  {
    type: "resetForm",
    label: "Reset form",
    group: "Forms and comments",
    fields: [],
    summary: () => "all fields go back to their default values",
    run: (engine, _s, context) =>
      takeIn(context, async () => {
        context.changed(await engine.call("resetForm"));
        return "form reset";
      }),
  },
  {
    type: "importComments",
    label: "Import comments",
    group: "Forms and comments",
    fields: [],
    summary: () => "from an XFDF or FDF file that you select at run time",
    inputs: () => [{ key: "file", kind: "file", label: "Comments to import", accept: ".xfdf,.fdf" }],
    run: (engine, _s, context) =>
      takeIn(context, async () => {
        const result = await engine.call("importComments", inputFile(context, "file").bytes);
        context.changed(result.info);
        for (const skipped of result.skipped) context.warn(skipped);
        return `${plural(result.added, "comment")} added`;
      }),
  },
  {
    type: "exportComments",
    label: "Export comments",
    group: "Forms and comments",
    fields: [{ key: "format", label: "Format", kind: "choice", initial: "xfdf", options: options({ xfdf: "XFDF", fdf: "FDF" }) }],
    summary: (s) => `as ${str(s, "format").toUpperCase()}`,
    async run(engine, s, context) {
      const format = str(s, "format") as "fdf";
      await context.output(`${base(context.fileName)} comments.${format}`, await engine.call("exportComments", format, context.fileName));
      return "comments exported";
    },
  },
  {
    type: "removeHidden",
    label: "Remove hidden data",
    group: "Protect",
    fields: [{ key: "kinds", label: "What to remove", kind: "choices", initial: ["metadata", "scripts", "thumbnails", "leftovers", "hiddenText"], options: options(HIDDEN) }],
    summary: (s) => shorten(list(s, "kinds").map((k) => HIDDEN[k as HiddenKind].toLowerCase()).join(", ")),
    problem: (s) => (list(s, "kinds").length ? null : "Select the data to remove."),
    async run(engine, s, context) {
      const present = new Set((await engine.call("inspectHidden")).filter((item) => item.count > 0).map((item) => item.kind));
      const kinds = (list(s, "kinds") as HiddenKind[]).filter((k) => present.has(k));
      if (!kinds.length) return "the document had no data of these types";
      const { removed, info } = await engine.call("removeHidden", kinds);
      context.changed(info);
      return `removed: ${kinds.filter((k) => removed[k]).map((k) => `${removed[k]} ${HIDDEN[k].toLowerCase()}`).join("; ")}`;
    },
  },
  {
    type: "applyRedactions",
    label: "Apply redaction marks",
    group: "Protect",
    fields: [],
    summary: () => "permanently removes the content below the redaction marks",
    async run(engine, _s, context) {
      if (!(await engine.call("redactMarks")).length) {
        context.warn("The document has no redaction marks.");
        return "nothing redacted";
      }
      const result = await engine.call("applyRedactions");
      context.changed(result.info);
      if (result.leftBehind.length) throw new Error("The program still finds text in a redacted area.");
      return `${plural(result.applied, "mark")} applied`;
    },
  },
  {
    type: "findRedact",
    label: "Find and redact",
    group: "Protect",
    fields: [
      { key: "patterns", label: "Find", kind: "choices", initial: [], options: options(PATTERNS) },
      { key: "words", label: "Words or phrases, one on each line", kind: "text", initial: "", lines: true },
      { key: "regex", label: "Regular expression", kind: "text", initial: "" },
      { key: "overlay", label: "Overlay text", kind: "text", initial: "" },
      { key: "apply", label: "Redact immediately", description: "If you clear this, the program only marks the results. You can then examine them.", kind: "check", initial: true },
    ],
    summary: (s) => shorten([...list(s, "patterns").map((p) => PATTERNS[p as keyof typeof PATTERNS].toLowerCase()), ...str(s, "words").split("\n").filter(Boolean), str(s, "regex")].filter(Boolean).join(", ")) + (yes(s, "apply") ? "" : " (mark only)"),
    problem(s) {
      try {
        new RegExp(str(s, "regex"));
      } catch {
        return "The program cannot read that regular expression.";
      }
      return patternsOf(s).length ? null : "Select a pattern or type the text to find.";
    },
    async run(engine, s, context) {
      const hits = await engine.call("findToRedact", await context.pages(), patternsOf(s));
      if (!hits.length) return "no results";
      const already = (await engine.call("redactMarks")).length;
      const added = await engine.call("addRedactMarks", hits.map((hit) => ({ page: hit.page, quads: hit.quads, look: { overlay: str(s, "overlay") } })));
      context.changed(added.info);
      if (!yes(s, "apply")) return `${plural(hits.length, "result")} marked`;
      const result = await engine.call("applyRedactions", [...new Set(hits.map((hit) => hit.page))]);
      context.changed(result.info);
      if (result.leftBehind.length) throw new Error("The program still finds text in a redacted area.");
      if (already && result.applied > hits.length) context.warn("The program also applied the marks that were already on those pages.");
      return `${plural(hits.length, "result")} redacted`;
    },
  },
  {
    type: "protect",
    label: "Protect with a password",
    group: "Protect",
    fields: [
      { key: "requireOpen", label: "Set an open password", kind: "check", initial: false },
      ...ALLOWED.map(([key, label]): Field => ({ key, label, kind: "check", initial: key === "print" || key === "accessibility" })),
      { key: "method", label: "Encryption", kind: "choice", initial: "aes-256", options: options({ "aes-256": "AES 256-bit", "aes-128": "AES 128-bit" }) },
    ],
    summary(s) {
      const withheld = ALLOWED.filter(([key]) => !yes(s, key)).length;
      return `${yes(s, "requireOpen") ? "open password, " : ""}${withheld ? `${plural(withheld, "permission")} not given` : "all permissions given"}, the program asks for passwords at run time`;
    },
    problem: (s) => (yes(s, "requireOpen") || ALLOWED.some(([key]) => !yes(s, key)) ? null : "Set an open password, or clear at least one permission."),
    inputs: (s) => [
      ...(yes(s, "requireOpen") ? [{ key: "open", kind: "password" as const, label: "Open password for the protected files", repeat: true }] : []),
      ...(ALLOWED.some(([key]) => !yes(s, key)) ? [{ key: "permissions", kind: "password" as const, label: "Permissions password", repeat: true }] : []),
    ],
    async run(engine, s, context) {
      const permissions = Object.fromEntries(ALLOWED.flatMap(([key, , names]) => names.map((name) => [name, yes(s, key)]))) as Permissions;
      const settings = {
        openPassword: context.password("open"),
        permissionsPassword: context.password("permissions"),
        permissions,
        method: str(s, "method") as "aes-256",
      };
      if (yes(s, "requireOpen") && !settings.openPassword) throw new Error("You did not type an open password.");
      const problems = await engine.call("checkSecurity", settings);
      if (problems.length) throw new Error(problems[0]);
      context.protect(settings);
      return "protection set for the next save";
    },
  },
  {
    type: "unprotect",
    label: "Remove protection",
    group: "Protect",
    fields: [],
    summary: () => "the program asks for the password at run time",
    inputs: () => [{ key: "password", kind: "password", label: "Permissions password of the files", optional: true }],
    async run(engine, _s, context) {
      const security = await engine.call("security");
      if (!security.encrypted) return "the document had no protection";
      if (!security.fullAccess) {
        const password = context.password("password");
        if (!password) throw new Error("The permissions password is necessary. You did not type one.");
        await engine.call("unlock", password);
        context.unlocked(password);
      }
      context.protect(null);
      return "protection removed for the next save";
    },
  },
  {
    type: "optimize",
    label: "Decrease file size",
    group: "Create and convert",
    fields: [
      { key: "pictures", label: "Images", kind: "choice", initial: "screen", options: options({ keep: "Do not change", print: "Quality for print", screen: "Quality for screen", small: "Smallest readable size" }) },
      // Off unless asked for, so that actions saved before it was here do what they did.
      { key: "scans", label: "Store scanned text in black and white", kind: "check", initial: false, when: (s) => s.pictures !== "keep" },
      { key: "fonts", label: "Keep only the used characters of fonts", kind: "check", initial: true },
      { key: "unused", label: "Remove unused data", kind: "check", initial: true },
      { key: "extras", label: "Remove thumbnails and private data of other programs", kind: "check", initial: true },
      { key: "metadata", label: "Remove document properties", kind: "check", initial: false },
      { key: "bookmarks", label: "Remove bookmarks", kind: "check", initial: false },
      { key: "attachments", label: "Remove attachments", kind: "check", initial: false },
      { key: "flatten", label: "Flatten comments and form fields", kind: "check", initial: false },
    ],
    summary: (s) => ({ keep: "images not changed", print: "images for print", screen: "images for screen", small: "smallest images" })[str(s, "pictures")]!,
    async run(engine, s, context) {
      const result = await engine.call("optimize", {
        ...PICTURES[str(s, "pictures")],
        scans: yes(s, "scans") && str(s, "pictures") !== "keep",
        subsetFonts: yes(s, "fonts"),
        removeUnused: yes(s, "unused"),
        discard: { thumbnails: yes(s, "extras"), privateData: yes(s, "extras"), alternateImages: yes(s, "extras"), metadata: yes(s, "metadata"), bookmarks: yes(s, "bookmarks"), attachments: yes(s, "attachments") },
        flatten: yes(s, "flatten") ? { forms: true, comments: true } : undefined,
      });
      const sizes = `${result.before.total} to ${result.after.total} bytes`;
      const takes = yes(s, "metadata") || yes(s, "bookmarks") || yes(s, "attachments") || yes(s, "flatten");
      if (!takes && result.after.total >= result.before.total) return `these settings cannot decrease the file size (${sizes})`;
      await context.replace(result.bytes);
      return `size decreased, ${sizes}`;
    },
  },
  {
    type: "standard",
    label: "Convert to PDF/A or PDF/X",
    group: "Create and convert",
    fields: [
      { key: "standard", label: "Standard", kind: "choice", initial: "PDF/A-2b", options: (["PDF/A-1b", "PDF/A-2b", "PDF/A-2u", "PDF/A-3b", "PDF/X-1a", "PDF/X-3"] as const).map((v) => ({ value: v, label: v })) },
      { key: "allowLoss", label: "Convert also if some content is lost", kind: "check", initial: false },
      { key: "mustConvert", label: "Count a file as failed if the program cannot convert it", kind: "check", initial: false },
    ],
    summary: (s) => `${str(s, "standard")}${yes(s, "allowLoss") ? ", content loss permitted" : ""}`,
    async run(engine, s, context) {
      const standard = str(s, "standard") as Standard;
      const result = await engine.call("convertToStandard", { standard, allowLoss: yes(s, "allowLoss") });
      if (!result.bytes) {
        const why = `Not converted to ${standard}: ${result.remaining.map((p) => p.message).join("; ")}`;
        if (yes(s, "mustConvert")) throw new Error(why);
        context.warn(why);
        return "not converted";
      }
      await context.replace(result.bytes);
      return `converted to ${standard}`;
    },
  },
  {
    type: "ocr",
    label: "Recognize text",
    group: "Create and convert",
    fields: [{ key: "language", label: "Language", kind: "choice", initial: "eng", options: options({ eng: "English" }) }],
    summary: () => "on pages that have no text, in English",
    async run(engine, s, context) {
      const { pages } = await engine.call("ocrPlan", await context.pages());
      if (!pages.length) return "every page already has text";
      const reader = await context.openReader(str(s, "language"));
      const read: OcrPage[] = [];
      try {
        for (const page of pages) {
          context.checkStop();
          read.push(await reader.read(await engine.call("ocrInput", page, 300)));
        }
      } finally {
        await reader.close();
      }
      const words = countWords(read);
      if (words) context.changed(await engine.call("applyOcr", read));
      return `${plural(words, "word")} found on ${plural(pages.length, "page")}`;
    },
  },
  {
    type: "export",
    label: "Export",
    group: "Files",
    fields: [
      { key: "format", label: "As", kind: "choice", initial: "text", options: options({ png: "PNG images", jpeg: "JPEG images", text: "Plain text", word: "Word document", excel: "Excel workbook", powerpoint: "PowerPoint presentation" }) },
      { key: "dpi", label: "Pixels per inch", kind: "number", initial: 150, min: 18, max: 1200, whole: true, when: (s) => s.format === "png" || s.format === "jpeg" },
      PAGES,
    ],
    summary: (s) => `${EXPORTS[str(s, "format") as keyof typeof EXPORTS]}, ${pagesText(s)}`,
    problem: (s) => pagesProblem(str(s, "pages")),
    async run(engine, s, context) {
      const pages = await chosen(s, context);
      if (!pages.length) return "nothing exported";
      const format = str(s, "format");
      const name = base(context.fileName);
      if (format === "png" || format === "jpeg") {
        const digits = String((await context.pages()).length).length;
        for (const page of pages) {
          context.checkStop();
          const bytes = await engine.call("exportImage", page, { format, dpi: num(s, "dpi"), quality: 85 });
          await context.output(`${name} page ${String(page + 1).padStart(digits, "0")}.${format === "jpeg" ? "jpg" : "png"}`, bytes);
        }
        return plural(pages.length, "image");
      }
      if (format === "text") await context.output(`${name}.txt`, new TextEncoder().encode(await engine.call("exportText", pages, { between: "formFeed" })));
      else if (format === "word") await context.output(`${name}.docx`, await engine.call("exportWord", pages, { layout: "flow", headers: true }));
      else if (format === "excel") await context.output(`${name}.xlsx`, await engine.call("exportExcel", pages, { sheets: "tables", typed: true }));
      else await context.output(`${name}.pptx`, await engine.call("exportPowerPoint", pages, { slides: "editable" }));
      return `exported ${EXPORTS[format as keyof typeof EXPORTS]}`;
    },
  },
  {
    type: "split",
    label: "Split",
    group: "Files",
    fields: [
      { key: "by", label: "Split method", kind: "choice", initial: "count", options: options({ count: "After a set number of pages", bookmarks: "At top-level bookmarks", size: "By file size" }) },
      { key: "pages", label: "Pages in each file", kind: "number", initial: 1, min: 1, max: 1_000_000, whole: true, when: (s) => s.by === "count" },
      { key: "megabytes", label: "Maximum megabytes in each file", kind: "number", initial: 5, min: 0.01, max: 2000, when: (s) => s.by === "size" },
    ],
    summary: (s) => (str(s, "by") === "count" ? `every ${plural(num(s, "pages"), "page")}` : str(s, "by") === "size" ? `files of ${num(s, "megabytes")} MB maximum` : "at bookmarks"),
    async run(engine, s, context) {
      const by: SplitBy =
        str(s, "by") === "count" ? { kind: "count", pages: num(s, "pages") } : str(s, "by") === "size" ? { kind: "size", bytes: Math.round(num(s, "megabytes") * 1_000_000) } : { kind: "bookmarks", level: 1 };
      const parts = await engine.call("splitPlan", by);
      for (const part of parts) {
        context.checkStop();
        await context.output(`${base(context.fileName)} - ${part.name}.pdf`, await engine.call("extractPart", part));
      }
      return `split into ${plural(parts.length, "file")}`;
    },
  },
];

export const stepKind = (type: string) => STEPS.find((kind) => kind.type === type);

/** The settings a new step of this kind starts with. */
export const defaults = (kind: StepKind): Settings => Object.fromEntries(kind.fields.map((field) => [field.key, structuredClone(field.initial)]));


