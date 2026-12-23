/**
 * The arithmetic and words of the protect dialogs: permissions as choices,
 * password checks, search patterns, moving redaction boxes and the names of
 * hidden information. No React and no DOM, so it can be tested.
 */
import type {
  HiddenItem,
  HiddenKind,
  Permissions,
  RedactHit,
  RedactLook,
  RedactMark,
  RedactPattern,
  SecurityInfo,
  SecuritySettings,
} from "../../engine/protect-types";
import type { PageInfo, Quad, Rect, Rgb } from "../../engine/types";

// ---- Permissions -----------------------------------------------------------

export type PrintChoice = "none" | "low" | "high";
export type ChangeChoice = "none" | "assemble" | "forms" | "comments" | "any";

export interface PermissionChoices {
  printing: PrintChoice;
  changes: ChangeChoice;
  copy: boolean;
  accessibility: boolean;
}

export const PRINT_OPTIONS: { value: PrintChoice; label: string }[] = [
  { value: "none", label: "Not allowed" },
  { value: "low", label: "Low resolution only" },
  { value: "high", label: "High resolution" },
];

export const CHANGE_OPTIONS: { value: ChangeChoice; label: string }[] = [
  { value: "none", label: "None" },
  { value: "assemble", label: "Inserting, deleting and rotating pages" },
  { value: "forms", label: "Filling in forms and signing" },
  { value: "comments", label: "Commenting, filling in forms and signing" },
  { value: "any", label: "Anything but extracting pages" },
];

type ChangeFlags = Pick<Permissions, "edit" | "annotate" | "fillForms" | "assemble">;

const CHANGE_FLAGS: Record<ChangeChoice, ChangeFlags> = {
  none: { edit: false, annotate: false, fillForms: false, assemble: false },
  assemble: { edit: false, annotate: false, fillForms: false, assemble: true },
  forms: { edit: false, annotate: false, fillForms: true, assemble: false },
  comments: { edit: false, annotate: true, fillForms: true, assemble: false },
  any: { edit: true, annotate: true, fillForms: true, assemble: true },
};

export function permissionsFromChoices({ printing, changes, copy, accessibility }: PermissionChoices): Permissions {
  return {
    print: printing !== "none",
    printHigh: printing === "high",
    copy,
    ...CHANGE_FLAGS[changes],
    accessibility,
  };
}

/**
 * The choices nearest to any combination of flags, never allowing more than
 * the flags do, so that applying what is shown cannot widen the protection.
 * Commenting counts as allowing forms to be filled in, as it does in PDF.
 */
export function choicesFromPermissions(p: Permissions): PermissionChoices {
  const fillForms = p.fillForms || p.annotate;
  const changes: ChangeChoice =
    p.edit && p.annotate
      ? "any"
      : p.annotate
        ? "comments"
        : fillForms
          ? "forms"
          : p.assemble
            ? "assemble"
            : "none";
  return {
    printing: !p.print ? "none" : p.printHigh ? "high" : "low",
    changes,
    copy: p.copy,
    accessibility: p.accessibility,
  };
}

export const isRestricted = (p: Permissions) => Object.values(p).some((allowed) => !allowed);

export const ALL_ALLOWED: Permissions = permissionsFromChoices({
  printing: "high",
  changes: "any",
  copy: true,
  accessibility: true,
});

// ---- Passwords -------------------------------------------------------------

/** What length alone says about a password; empty for none. */
export function passwordHint(password: string): string {
  const length = Array.from(password).length;
  if (!length) return "";
  if (length < 8) return "Short: it could be guessed quickly. 12 characters or more is much better.";
  if (length < 12) return "Fair length. 12 characters or more is better.";
  return "Good length. Avoid names, dates and common phrases.";
}

export interface SecurityForm {
  requireOpen: boolean;
  openPassword: string;
  openConfirm: string;
  restrict: boolean;
  permissionsPassword: string;
  permissionsConfirm: string;
  choices: PermissionChoices;
  method: SecuritySettings["method"];
}

/** The form as it starts: as the document is protected, with every password empty. */
export function formFrom(info: SecurityInfo): SecurityForm {
  return {
    requireOpen: info.openPassword,
    openPassword: "",
    openConfirm: "",
    restrict: info.encrypted && isRestricted(info.permissions),
    permissionsPassword: "",
    permissionsConfirm: "",
    choices: choicesFromPermissions(info.permissions),
    method: info.method?.includes("128") ? "aes-128" : "aes-256",
  };
}

export type SecurityField = "openPassword" | "openConfirm" | "permissionsPassword" | "permissionsConfirm" | "nothing";

function confirmError(password: string, confirm: string): string | undefined {
  if (password === confirm) return undefined;
  return confirm ? "The two passwords do not match" : "Type the password again to confirm it";
}

export function securityErrors(form: SecurityForm): Partial<Record<SecurityField, string>> {
  const errors: Partial<Record<SecurityField, string>> = {};
  const restricted = form.restrict && isRestricted(permissionsFromChoices(form.choices));
  if (form.requireOpen) {
    if (!form.openPassword) errors.openPassword = "Enter the password needed to open the document";
    const confirm = confirmError(form.openPassword, form.openConfirm);
    if (confirm) errors.openConfirm = confirm;
  }
  if (form.restrict) {
    if (restricted && !form.permissionsPassword) errors.permissionsPassword = "Enter a permissions password";
    else if (form.requireOpen && form.openPassword && form.openPassword === form.permissionsPassword) {
      errors.permissionsPassword = "This must differ from the password that opens the document";
    }
    const confirm = confirmError(form.permissionsPassword, form.permissionsConfirm);
    if (confirm) errors.permissionsConfirm = confirm;
  }
  if (!form.requireOpen && !(form.restrict && (restricted || form.permissionsPassword))) {
    errors.nothing = form.restrict
      ? "Nothing is restricted: every permission is allowed."
      : "Choose a password to open, or what to restrict.";
  }
  return errors;
}

export function settingsFrom(form: SecurityForm): SecuritySettings {
  return {
    ...(form.requireOpen && { openPassword: form.openPassword }),
    ...(form.restrict && form.permissionsPassword && { permissionsPassword: form.permissionsPassword }),
    permissions: form.restrict ? permissionsFromChoices(form.choices) : { ...ALL_ALLOWED },
    method: form.method,
  };
}

// ---- Looking for text to redact --------------------------------------------

export type SimpleKind = "email" | "phone" | "ssn" | "card" | "date";

export const SIMPLE_PATTERNS: { kind: SimpleKind; label: string }[] = [
  { kind: "email", label: "Email addresses" },
  { kind: "phone", label: "Phone numbers" },
  { kind: "ssn", label: "US social security numbers" },
  { kind: "card", label: "Payment card numbers" },
  { kind: "date", label: "Dates" },
];

export interface FindForm {
  mode: "words" | "patterns" | "regex";
  words: string;
  matchCase: boolean;
  wholeWord: boolean;
  kinds: SimpleKind[];
  regex: string;
}

/** What is wrong with a regular expression, in words; null when it can be used. */
export function regexError(source: string): string | null {
  if (!source) return "Enter a regular expression";
  let compiled: RegExp;
  try {
    compiled = new RegExp(source);
  } catch (error) {
    const reason = String(error instanceof Error ? error.message : error).split(": ").pop();
    return `This is not a complete regular expression (${reason})`;
  }
  return compiled.test("") ? "This also matches empty text, so it cannot mark anything useful" : null;
}

export function patternsFrom(form: FindForm): RedactPattern[] | { error: string } {
  if (form.mode === "words") {
    const lines = [...new Set(form.words.split(/\r?\n/).map((l) => l.trim()).filter(Boolean))];
    if (!lines.length) return { error: "Enter at least one word or phrase" };
    return lines.map((text) => ({ kind: "text", text, matchCase: form.matchCase, wholeWord: form.wholeWord }));
  }
  if (form.mode === "patterns") {
    if (!form.kinds.length) return { error: "Choose at least one kind of thing to look for" };
    return SIMPLE_PATTERNS.filter((p) => form.kinds.includes(p.kind)).map((p) => ({ kind: p.kind }));
  }
  const error = regexError(form.regex);
  return error ? { error } : [{ kind: "regex", source: form.regex, matchCase: form.matchCase }];
}

/** How much text is kept before a match in a one-line list row. */
const LEAD = 30;

/** A hit's context split around the matched text, the lead cut short so the match stays in sight. */
export function splitContext(context: string, text: string): { before: string; match: string; after: string } {
  const flat = (s: string) => s.replace(/\s+/g, " ").trim();
  const line = flat(context);
  const match = flat(text);
  let at = line.indexOf(match);
  if (at < 0) at = line.toLowerCase().indexOf(match.toLowerCase());
  if (at < 0 || !match) return { before: "", match: match || line, after: match && line ? ` — ${line}` : "" };
  const before = line.slice(0, at);
  return {
    before: before.length > LEAD ? `…${before.slice(-LEAD)}` : before,
    match: line.slice(at, at + match.length),
    after: line.slice(at + match.length),
  };
}

export type HitRow = { kind: "page"; page: number; count: number } | { kind: "hit"; index: number; hit: RedactHit };

/** The hits as the rows of a list: a heading for each page, then its hits. `index` is the place in `hits`. */
export function hitRows(hits: RedactHit[]): HitRow[] {
  const pages = new Map<number, number[]>();
  hits.forEach((hit, i) => {
    const list = pages.get(hit.page);
    if (list) list.push(i);
    else pages.set(hit.page, [i]);
  });
  const rows: HitRow[] = [];
  for (const page of [...pages.keys()].sort((a, b) => a - b)) {
    const list = pages.get(page)!;
    rows.push({ kind: "page", page, count: list.length });
    for (const index of list) rows.push({ kind: "hit", index, hit: hits[index] });
  }
  return rows;
}

// ---- Redaction marks -------------------------------------------------------

/** Smallest width and height of a new or resized box, in points. */
export const MIN_BOX = 4;

export const rectQuad = ([x0, y0, x1, y1]: Rect): Quad => [x0, y0, x1, y0, x0, y1, x1, y1];

/** A rectangle moved by (dx, dy), stopped at the page's edges. */
export function moveRect([x0, y0, x1, y1]: Rect, dx: number, dy: number, page: PageInfo): Rect {
  const x = Math.min(Math.max(0, page.width - x1), Math.max(Math.min(0, -x0), dx));
  const y = Math.min(Math.max(0, page.height - y1), Math.max(Math.min(0, -y0), dy));
  return [x0 + x, y0 + y, x1 + x, y1 + y];
}

export const clipRect = ([x0, y0, x1, y1]: Rect, page: PageInfo): Rect => [
  Math.max(0, x0),
  Math.max(0, y0),
  Math.min(page.width, x1),
  Math.min(page.height, y1),
];

/** Marks in reading order: down the page, then across. */
export const markOrder = (marks: RedactMark[]) =>
  [...marks].sort((a, b) => a.bounds[1] - b.bounds[1] || a.bounds[0] - b.bounds[0] || a.id - b.id);

const NAME_LENGTH = 40;

export function markName(mark: RedactMark): string {
  const chars = Array.from(mark.text.replace(/\s+/g, " ").trim());
  const text = chars.length > NAME_LENGTH ? `${chars.slice(0, NAME_LENGTH).join("").trimEnd()}…` : chars.join("");
  return `Redaction mark, page ${mark.page + 1}: ${text ? `'${text}'` : "an area with no text"}`;
}

export const countPages = (marks: { page: number }[]) => new Set(marks.map((m) => m.page)).size;

export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

// ---- The look of a redacted area -------------------------------------------

export const FILL_CHOICES: { name: string; rgb: Rgb }[] = [
  { name: "Black", rgb: [0, 0, 0] },
  { name: "White", rgb: [1, 1, 1] },
  { name: "Gray", rgb: [0.5, 0.5, 0.5] },
];

export const OVERLAY_COLORS: { name: string; rgb: Rgb }[] = [
  { name: "White", rgb: [1, 1, 1] },
  { name: "Black", rgb: [0, 0, 0] },
  { name: "Red", rgb: [0.9, 0.1, 0.1] },
];

/** REDACTED and the exemption codes of the US Freedom of Information Act. */
export const OVERLAY_PRESETS = ["REDACTED", ...Array.from({ length: 9 }, (_, i) => `(b)(${i + 1})`)];

export function rgbToHex(rgb: Rgb): string {
  return `#${rgb.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, "0")).join("")}`;
}

export function hexToRgb(hex: string): Rgb {
  const n = parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/** The overlay words as drawn: once, or enough of them to fill an area that hides what does not fit. */
export function overlayText(look: RedactLook, width: number, height: number, size: number): string {
  if (!look.repeat || !look.overlay) return look.overlay;
  const perLine = width / (size * 0.5 * (look.overlay.length + 1));
  const times = Math.min(400, Math.max(1, Math.ceil(perLine * Math.max(1, height / size)) + 1));
  return Array<string>(times).fill(look.overlay).join(" ");
}

// ---- Hidden information ----------------------------------------------------

export const HIDDEN_LABELS: Record<HiddenKind, { name: string; about: string; caution?: string }> = {
  metadata: { name: "Document details", about: "Title, author, subject, keywords, dates and the program that made the file." },
  attachments: { name: "Attached files", about: "Files carried inside the document." },
  bookmarks: {
    name: "Bookmarks",
    about: "The outline in the side panel, whose titles can repeat words from the pages.",
    caution: "Removing bookmarks takes away that way of moving around the document.",
  },
  comments: { name: "Comments and markup", about: "Notes, highlights, drawings and replies, with their authors' names." },
  formFields: {
    name: "Form fields",
    about: "Fields that can be filled in, with their values and settings.",
    caution: "Form fields will be flattened: what they show stays on the page, and they can no longer be filled in.",
  },
  hiddenText: {
    name: "Hidden text",
    about: "Text that is in the file but not shown: invisible, or outside the page.",
    caution: "A scanned document is searched through its hidden text. Removing it makes the document unsearchable.",
  },
  hiddenLayers: {
    name: "Hidden layers",
    about: "Content on layers that are switched off. Layers can no longer be switched afterwards.",
  },
  scripts: {
    name: "Scripts and actions",
    about: "JavaScript and other actions that run by themselves.",
    caution: "Scripts include form calculations and checks, which will stop working.",
  },
  links: {
    name: "Links",
    about: "Places to click that lead to other pages or to addresses.",
    caution: "Removing links takes away that way of moving around the document.",
  },
  thumbnails: { name: "Page thumbnails", about: "Small pictures of the pages stored in the file, which may show old content." },
  leftovers: {
    name: "Leftover data",
    about: "Earlier versions kept inside the file, objects no longer used, and private data of the programs that made it.",
  },
};

/** "Pages 1, 2, 5" from zero-based pages, cut short. */
export function pageList(pages: HiddenItem["pages"]): string {
  if (!pages?.length) return "";
  const shown = pages.slice(0, 10).map((p) => p + 1).join(", ");
  return `${pages.length === 1 ? "Page" : "Pages"} ${shown}${pages.length > 10 ? " and more" : ""}`;
}
