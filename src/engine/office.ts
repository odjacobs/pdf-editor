/// What Word, Excel and PowerPoint files have in common: each is a ZIP of
/// XML parts, with a list of what kind each part is and lists of how the
/// parts refer to one another.
import { zip, type ZipEntry } from "./zip";

/** Text as it may stand in XML: marked-up characters escaped, and those XML cannot hold at all left out. */
export function xml(text: string): string {
  return text
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

/** A color as Office writes it: RRGGBB. */
export const hex = (color: number) => (color & 0xffffff).toString(16).padStart(6, "0").toUpperCase();

/** Points as the units Office drawings use (914400 to the inch). */
export const emu = (points: number) => Math.round(points * 12700);

export interface Relation {
  id: string;
  type: string;
  target: string;
  external?: boolean;
}

const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
export const REL_TYPE = {
  document: `${REL}/officeDocument`,
  styles: `${REL}/styles`,
  numbering: `${REL}/numbering`,
  settings: `${REL}/settings`,
  image: `${REL}/image`,
  hyperlink: `${REL}/hyperlink`,
  header: `${REL}/header`,
  footer: `${REL}/footer`,
  worksheet: `${REL}/worksheet`,
  slide: `${REL}/slide`,
  slideMaster: `${REL}/slideMaster`,
  slideLayout: `${REL}/slideLayout`,
  theme: `${REL}/theme`,
};

export function relations(list: Relation[]): string {
  const each = list.map((r) => `<Relationship Id="${r.id}" Type="${r.type}" Target="${xml(r.target)}"${r.external ? ' TargetMode="External"' : ""}/>`);
  return `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${each.join("")}</Relationships>`;
}

/** The parts of a file being put together. */
export class Package {
  private entries: ZipEntry[] = [];
  private kinds = new Map<string, string>();
  private pictures = new Map<string, string>();

  /** Add a part; `kind` is its content type, needed for all but pictures and relation lists. */
  add(name: string, data: string | Uint8Array, kind?: string): void {
    this.entries.push({ name, data, stored: typeof data !== "string" });
    if (kind) this.kinds.set(name, kind);
  }

  /** Add a picture under `folder` (such as "word/media"), once however often it is used; gives its file name. */
  picture(folder: string, format: "png" | "jpeg", bytes: Uint8Array): string {
    // Pictures are told apart by their size and a sample of their bytes: enough to spot the same picture used twice.
    let key = `${format}:${bytes.length}`;
    for (let i = 0; i < bytes.length; i += Math.max(1, bytes.length >> 6)) key += `,${bytes[i]}`;
    const known = this.pictures.get(key);
    if (known) return known;
    const name = `image${this.pictures.size + 1}.${format === "jpeg" ? "jpg" : "png"}`;
    this.pictures.set(key, name);
    this.add(`${folder}/${name}`, bytes);
    return name;
  }

  /** The finished file. */
  build(): Uint8Array {
    const overrides = [...this.kinds].map(([name, kind]) => `<Override PartName="/${xml(name)}" ContentType="${kind}"/>`);
    const types =
      `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Default Extension="png" ContentType="image/png"/>' +
      '<Default Extension="jpg" ContentType="image/jpeg"/>' +
      `${overrides.join("")}</Types>`;
    // The list of kinds comes first: readers look for it there.
    return zip([{ name: "[Content_Types].xml", data: types }, ...this.entries]);
  }
}
