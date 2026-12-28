/// What preflight can look for, the profiles built in, and what is done with
/// results that needs no document: putting stretches together, telling which
/// fix-ups answer what was found, and writing results out as text. Nothing
/// here touches MuPDF, so the UI imports it directly.
import type { CheckId, CheckSetting, ObjectKind, PreflightFix, PreflightGroup, PreflightProfile, PreflightResult, Severity } from "./preflight-types";

export interface CheckInfo {
  id: CheckId;
  group: "Fonts and text" | "Images" | "Color" | "Lines and print" | "Pages" | "Document";
  /** What is found, as a heading. */
  title: string;
  /** For a check that holds things to a number: what the number is, and what it is at first. */
  limit?: { label: string; initial: number; min: number; max: number };
}

export const CHECKS: CheckInfo[] = [
  { id: "font-not-embedded", group: "Fonts and text", title: "Fonts that are not embedded" },
  { id: "font-not-subset", group: "Fonts and text", title: "Fonts embedded in full, not as a subset" },
  { id: "font-type3", group: "Fonts and text", title: "Type 3 fonts" },
  { id: "text-small", group: "Fonts and text", title: "Small text", limit: { label: "Smaller than (points)", initial: 6, min: 0.5, max: 72 } },
  { id: "image-low-res", group: "Images", title: "Low-resolution color and gray images", limit: { label: "Below (pixels per inch)", initial: 225, min: 1, max: 4800 } },
  { id: "image-low-res-bw", group: "Images", title: "Low-resolution black-and-white images", limit: { label: "Below (pixels per inch)", initial: 600, min: 1, max: 4800 } },
  { id: "image-high-res", group: "Images", title: "Images with too much resolution", limit: { label: "Above (pixels per inch)", initial: 450, min: 36, max: 4800 } },
  { id: "image-low-quality", group: "Images", title: "Images with low compression quality", limit: { label: "JPEG quality below (1 to 100)", initial: 50, min: 1, max: 100 } },
  { id: "color-rgb", group: "Color", title: "RGB color" },
  { id: "color-cmyk", group: "Color", title: "CMYK color" },
  { id: "color-gray", group: "Color", title: "Gray" },
  { id: "color-lab", group: "Color", title: "Lab color" },
  { id: "color-icc", group: "Color", title: "Color with its own color profile (ICC-based or calibrated)" },
  { id: "color-spot", group: "Color", title: "Spot colors" },
  { id: "hairline", group: "Lines and print", title: "Very thin lines", limit: { label: "Thinner than (points)", initial: 0.25, min: 0.01, max: 5 } },
  { id: "transparency", group: "Lines and print", title: "Transparency" },
  { id: "overprint", group: "Lines and print", title: "Objects set to overprint" },
  { id: "white-overprint", group: "Lines and print", title: "White objects set to overprint (they will not show)" },
  { id: "boxes-missing", group: "Pages", title: "Pages without a trim or bleed box" },
  { id: "bleed-small", group: "Pages", title: "Too little bleed", limit: { label: "Less than (points)", initial: 8.5, min: 0.5, max: 72 } },
  { id: "page-size", group: "Pages", title: "Pages of different sizes" },
  { id: "page-rotation", group: "Pages", title: "Pages with different rotation" },
  { id: "empty-page", group: "Pages", title: "Empty pages" },
  { id: "layers", group: "Document", title: "Layers" },
  { id: "annotations", group: "Document", title: "Comments and form fields" },
  { id: "annotations-printing", group: "Document", title: "Comments and form fields that will print" },
  { id: "scripts", group: "Document", title: "JavaScript and actions" },
  { id: "attachments", group: "Document", title: "Attached files" },
  { id: "media", group: "Document", title: "Sound, video and 3D" },
  { id: "encryption", group: "Document", title: "Password or protection" },
  { id: "pdf-version", group: "Document", title: "PDF version", limit: { label: "Newer than", initial: 1.6, min: 1, max: 2 } },
  { id: "damaged", group: "Document", title: "Damaged or unreadable page content" },
];

export const checkInfo = (id: CheckId): CheckInfo => CHECKS.find((c) => c.id === id)!;

/** What preflight does not look for, said to the user. */
export const NOT_CHECKED = "The program does not measure total ink coverage. It does not make sure that artwork in the bleed goes to the edge of the bleed.";

const of = (checks: [CheckId, Severity, number?][]): PreflightProfile["checks"] =>
  Object.fromEntries(checks.map(([id, severity, limit]) => [id, limit === undefined ? { severity } : { severity, limit }]));

export const BUILT_IN: readonly PreflightProfile[] = [
  {
    name: "Sheetfed offset (CMYK)",
    description: "For coated paper on a sheetfed press.",
    checks: of([
      ["font-not-embedded", "error"], ["damaged", "error"], ["encryption", "error"],
      ["color-rgb", "error"], ["color-lab", "warning"], ["color-icc", "warning"], ["color-spot", "warning"], ["color-cmyk", "info"],
      ["image-low-res", "warning", 225], ["image-low-res-bw", "warning", 600], ["image-high-res", "info", 450], ["image-low-quality", "warning", 50],
      ["text-small", "warning", 5], ["font-type3", "warning"], ["hairline", "warning", 0.25],
      ["white-overprint", "error"], ["overprint", "info"], ["transparency", "info"],
      ["boxes-missing", "warning"], ["bleed-small", "error", 8.5], ["page-size", "info"], ["empty-page", "info"],
      ["annotations-printing", "warning"], ["layers", "warning"], ["media", "warning"], ["pdf-version", "info", 1.6],
    ]),
  },
  {
    name: "Digital print (color)",
    description: "For a digital press or a copy shop.",
    checks: of([
      ["font-not-embedded", "error"], ["damaged", "error"], ["encryption", "warning"],
      ["image-low-res", "warning", 150], ["image-low-res-bw", "warning", 300], ["image-high-res", "info", 600], ["image-low-quality", "warning", 40],
      ["text-small", "warning", 5], ["hairline", "warning", 0.2], ["white-overprint", "warning"], ["transparency", "info"], ["color-spot", "info"],
      ["bleed-small", "warning", 8.5], ["page-size", "warning"], ["empty-page", "info"], ["annotations-printing", "info"], ["layers", "info"],
    ]),
  },
  {
    name: "Newspaper",
    description: "For newsprint, with coarse screens and ink that spreads.",
    checks: of([
      ["font-not-embedded", "error"], ["damaged", "error"], ["encryption", "error"],
      ["color-rgb", "error"], ["color-lab", "error"], ["color-spot", "error"], ["color-icc", "warning"],
      ["image-low-res", "warning", 170], ["image-low-res-bw", "warning", 600], ["image-high-res", "info", 340], ["image-low-quality", "warning", 40],
      ["text-small", "warning", 7], ["hairline", "warning", 0.3], ["white-overprint", "error"], ["transparency", "warning"], ["overprint", "info"],
      ["page-size", "warning"], ["annotations-printing", "warning"], ["layers", "warning"], ["pdf-version", "warning", 1.6],
    ]),
  },
  {
    name: "Office print",
    description: "For an office printer.",
    checks: of([
      ["font-not-embedded", "warning"], ["damaged", "error"], ["image-low-res", "info", 100], ["image-high-res", "info", 600],
      ["text-small", "warning", 6], ["hairline", "info", 0.1], ["page-size", "warning"], ["page-rotation", "info"],
      ["empty-page", "info"], ["annotations-printing", "info"],
    ]),
  },
  {
    name: "Screen and web",
    description: "For documents that people read on a screen or send to other people.",
    checks: of([
      ["font-not-embedded", "error"], ["font-not-subset", "warning"], ["damaged", "error"], ["encryption", "warning"],
      ["image-low-res", "info", 72], ["image-high-res", "warning", 220], ["color-cmyk", "warning"], ["color-spot", "info"],
      ["scripts", "warning"], ["attachments", "warning"], ["media", "info"], ["annotations", "info"], ["layers", "info"],
    ]),
  },
  ...(["PDF/X-1a", "PDF/X-3", "PDF/A-1b", "PDF/A-2b", "PDF/A-2u", "PDF/A-3b"] as const).map((standard) => ({
    name: standard,
    description: standard.startsWith("PDF/X") ? "The print standard. The program examines only a part of it." : "The archive standard. The program examines only a part of it.",
    standard,
    checks: of([["damaged", "error"]]),
  })),
];

/** A profile that makes one check, for looking for one thing. */
export function singleCheck(id: CheckId, limit?: number): PreflightProfile {
  const info = checkInfo(id);
  return { name: info.title, checks: { [id]: { severity: "warning", ...(info.limit ? { limit: limit ?? info.limit.initial } : {}) } } };
}

// ---- Profiles as files -------------------------------------------------------

const FORMAT = "pdf-editor-preflight";

export function profileToJson(profile: PreflightProfile): string {
  return JSON.stringify({ format: FORMAT, version: 1, ...profile }, null, 2);
}

/** A profile read back from JSON, with anything that is not part of one left out; throws, saying why, on what is not a profile. */
export function profileFromJson(text: string): PreflightProfile {
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("This file is not a preflight profile. It is not a JSON file.");
  }
  return cleanProfile(data);
}

export function cleanProfile(data: any): PreflightProfile {
  if (data?.format !== undefined && data.format !== FORMAT) throw new Error("This file is not a preflight profile.");
  if (typeof data?.name !== "string" || !data.name.trim() || typeof data.checks !== "object" || !data.checks) throw new Error("This file is not a preflight profile. It has no name or no checks.");
  const checks: PreflightProfile["checks"] = {};
  for (const info of CHECKS) {
    const given = data.checks[info.id] as Partial<CheckSetting> | undefined;
    if (!given) continue;
    if (!["error", "warning", "info"].includes(given.severity as string)) throw new Error(`The profile has no severity for "${info.title}". Use error, warning or info.`);
    const setting: CheckSetting = { severity: given.severity as Severity };
    if (info.limit) {
      const limit = given.limit ?? info.limit.initial;
      if (!(typeof limit === "number" && limit >= info.limit.min && limit <= info.limit.max)) throw new Error(`"${info.title}" must be a number from ${info.limit.min} to ${info.limit.max}.`);
      setting.limit = limit;
    }
    checks[info.id] = setting;
  }
  const standards = ["PDF/A-1b", "PDF/A-2b", "PDF/A-2u", "PDF/A-3b", "PDF/X-1a", "PDF/X-3"];
  return {
    name: data.name.trim(),
    ...(typeof data.description === "string" && data.description ? { description: data.description } : {}),
    ...(standards.includes(data.standard) ? { standard: data.standard } : {}),
    checks,
  };
}

// ---- Results -----------------------------------------------------------------

export const MAX_PLACES = 500;
const union = <T>(a: T[], b: T[]) => [...new Set([...a, ...b])];

/** Two stretches of one analysis, the earlier first, as one result. */
export function mergeResults(a: PreflightResult, b: PreflightResult): PreflightResult {
  const groups = new Map(a.groups.map((g) => [g.key, g]));
  for (const g of b.groups) {
    const held = groups.get(g.key);
    groups.set(g.key, !held ? g : { ...held, count: held.count + g.count, pages: union(held.pages, g.pages), places: [...held.places, ...g.places].slice(0, MAX_PLACES) });
  }
  const fonts = new Map(a.inventory.fonts.map((f) => [f.id, f]));
  for (const f of b.inventory.fonts) {
    const held = fonts.get(f.id);
    fonts.set(f.id, held ? { ...held, pages: union(held.pages, f.pages) } : f);
  }
  const pictures = new Map(a.inventory.pictures.map((p) => [p.id, p]));
  for (const p of b.inventory.pictures) {
    const held = pictures.get(p.id);
    pictures.set(p.id, held ? { ...held, ppi: Math.min(held.ppi, p.ppi) } : p);
  }
  const boxKey = (x: PreflightResult["inventory"]["boxes"][number]) => JSON.stringify([x.media, x.crop, x.trim, x.bleed, x.rotate]);
  const boxes = new Map(a.inventory.boxes.map((x) => [boxKey(x), x]));
  for (const x of b.inventory.boxes) {
    const held = boxes.get(boxKey(x));
    boxes.set(boxKey(x), held ? { ...held, pages: union(held.pages, x.pages) } : x);
  }
  return {
    ...a,
    analyzed: a.analyzed + b.analyzed,
    groups: sortGroups([...groups.values()]),
    inventory: {
      fonts: [...fonts.values()],
      pictures: [...pictures.values()],
      colorSpaces: union(a.inventory.colorSpaces, b.inventory.colorSpaces),
      spots: union(a.inventory.spots, b.inventory.spots),
      boxes: [...boxes.values()],
    },
  };
}

const RANK: Record<Severity, number> = { error: 0, warning: 1, info: 2 };
export const sortGroups = (groups: PreflightGroup[]) => groups.sort((x, y) => RANK[x.severity] - RANK[y.severity]);

/** How many findings of each severity. */
export function totals(result: PreflightResult): Record<Severity, number> {
  const sum = { error: 0, warning: 0, info: 0 };
  for (const g of result.groups) sum[g.severity] += g.count;
  return sum;
}

export interface OfferedFix {
  fix: PreflightFix;
  label: string;
  /** What is lost or changed, or what the fix cannot do. */
  note: string;
}

/** The fix-ups that answer what was found. */
export function fixesFor(result: PreflightResult, profile: PreflightProfile): OfferedFix[] {
  const found = (...checks: (CheckId | "standard")[]) => result.groups.some((g) => checks.includes(g.check));
  const rule = (name: string) => result.groups.some((g) => g.rule === name);
  const limit = (id: CheckId) => profile.checks[id]?.limit ?? checkInfo(id).limit!.initial;
  const offered: OfferedFix[] = [];
  const offer = (fix: PreflightFix, label: string, note: string) => offered.push({ fix, label, note });
  if (found("font-not-embedded") || rule("font-not-embedded"))
    offer({ kind: "embed-fonts" }, "Embed missing fonts", "Only for Helvetica, Times and Courier. To embed other fonts, use the program that created the document.");
  if (found("hairline")) offer({ kind: "thicken-lines", width: limit("hairline") }, `Increase line width to ${limit("hairline")} pt`, "The program does not change text outlines or lines in Type 3 characters.");
  if (found("color-rgb")) {
    offer({ kind: "convert-color", to: "cmyk", from: "rgb" }, "Convert RGB to CMYK", "This uses the general CMYK profile of the program, not the profile of your printer. Neutral grays change to black ink only. The program does not convert smooth shadings.");
    offer({ kind: "convert-color", to: "gray", from: "rgb" }, "Convert RGB to gray", "This changes the appearance of the pages. The program does not convert smooth shadings.");
  }
  if (found("color-rgb", "color-cmyk", "color-lab", "color-spot"))
    offer({ kind: "convert-color", to: "gray", from: "all" }, "Convert everything to gray", "This changes the appearance of the pages. The program does not convert smooth shadings, or spot colors with a mix that it cannot calculate.");
  if (found("annotations", "annotations-printing")) offer({ kind: "flatten-annotations" }, "Flatten comments and form fields", "They become part of the page. You cannot change them after this.");
  if (found("layers")) offer({ kind: "flatten-layers" }, "Flatten layers", "The program deletes content in hidden layers. You cannot show or hide layers after this.");
  if (found("scripts") || rule("scripts")) offer({ kind: "remove-scripts" }, "Remove JavaScript and actions", "Forms lose their script calculations and checks.");
  if (found("attachments") || rule("attachments")) offer({ kind: "remove-attachments" }, "Remove attached files", "The program deletes the files from the document.");
  if (found("boxes-missing", "bleed-small")) {
    const bleed = profile.checks["bleed-small"]?.limit ?? 0;
    offer({ kind: "set-boxes", bleed }, bleed ? `Set trim and bleed boxes (${bleed} pt bleed)` : "Set trim and bleed boxes", "This sets where the printer cuts the page. It draws nothing in the bleed. If a page has no trim box, the program puts the bleed inside the page edges.");
  }
  if (found("image-high-res")) {
    const above = limit("image-high-res");
    const to = Math.max(72, Math.min(above, Math.round(above * 0.7)));
    offer({ kind: "downsample", above, to }, `Decrease images above ${above} ppi to ${to} ppi`, "This deletes image detail. The program does not change black-and-white images and some other image types.");
  }
  return offered;
}

export const KIND_WORDS: Record<ObjectKind, string> = { text: "text", picture: "images", drawing: "drawings" };

/** "Pages 1, 3-5" for zero-based page numbers. */
export function pagesInWords(pages: number[]): string {
  const sorted = [...new Set(pages.filter((p) => p >= 0))].sort((a, b) => a - b);
  if (!sorted.length) return "";
  const runs: string[] = [];
  for (let i = 0; i < sorted.length; i++) {
    let j = i;
    while (sorted[j + 1] === sorted[j] + 1) j++;
    runs.push(j > i ? `${sorted[i] + 1}-${sorted[j] + 1}` : `${sorted[i] + 1}`);
    i = j;
  }
  const shown = runs.length > 12 ? [...runs.slice(0, 12), "and more"] : runs;
  return `${sorted.length === 1 ? "Page" : "Pages"} ${shown.join(", ")}`;
}

/** The report's words, a line each; `style` says which are headings. */
export function reportLines(result: PreflightResult, documentName: string): { text: string; style?: "title" | "heading" | "sub" }[] {
  const lines: ReturnType<typeof reportLines> = [];
  const add = (text: string, style?: "title" | "heading" | "sub") => void lines.push({ text, style });
  const sum = totals(result);
  add("Preflight report", "title");
  add(`Document: ${documentName}`);
  add(`Profile: ${result.profile}`);
  add(`Pages analyzed: ${result.analyzed} of ${result.pageCount}`);
  add(`Errors: ${sum.error}    Warnings: ${sum.warning}    Information: ${sum.info}`);
  add(NOT_CHECKED);
  if (result.standard) add(`The ${result.standard} check examines only the most frequent problems. It is not a full validation.`);
  add("");
  add("Findings", "heading");
  if (!result.groups.length) add("The program found no problems.");
  for (const g of result.groups) {
    add(`${g.severity === "info" ? "Information" : g.severity === "error" ? "Error" : "Warning"}: ${g.title} (${g.count})`, "sub");
    const pages = pagesInWords(g.pages);
    if (pages) add(`  ${pages}`);
    for (const place of g.places.slice(0, 20)) add(`    ${place.page < 0 ? "Document" : `Page ${place.page + 1}`}: ${place.detail}`);
    if (g.count > Math.min(20, g.places.length) && g.places.length) add(`    and ${g.count - Math.min(20, g.places.length)} more`);
  }
  const inv = result.inventory;
  add("");
  add("Fonts", "heading");
  if (!inv.fonts.length) add("None.");
  for (const f of inv.fonts) add(`${f.name}: ${f.type}, ${f.embedded ? (f.subset ? "embedded (subset)" : "embedded (full)") : "not embedded"}`);
  add("");
  add("Images", "heading");
  if (!inv.pictures.length) add("None.");
  for (const p of inv.pictures.slice(0, 200)) add(`Page ${p.page + 1}: ${p.width} x ${p.height}, ${Math.round(p.ppi)} ppi, ${p.color}, ${p.bits}-bit, ${p.filter || "not compressed"}`);
  if (inv.pictures.length > 200) add(`and ${inv.pictures.length - 200} more`);
  add("");
  add("Color spaces", "heading");
  add(inv.colorSpaces.join(", ") || "None.");
  add(`Spot colors: ${inv.spots.join(", ") || "none"}`);
  add("");
  add("Page boxes (points)", "heading");
  const box = (b: number[] | null) => (b ? `[${b.map((n) => Math.round(n * 100) / 100).join(" ")}]` : "none");
  for (const x of inv.boxes.slice(0, 50)) {
    add(pagesInWords(x.pages), "sub");
    add(`  Media ${box(x.media)}  Crop ${box(x.crop)}  Trim ${box(x.trim)}  Bleed ${box(x.bleed)}${x.rotate ? `  Rotated ${x.rotate}` : ""}`);
  }
  return lines;
}

export const reportText = (result: PreflightResult, documentName: string) => reportLines(result, documentName).map((l) => l.text).join("\n") + "\n";
