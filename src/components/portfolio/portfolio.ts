/** What the panel and its dialogs share: names, values as shown, and sorting. */
import type { PortfolioField, PortfolioFile, PortfolioFolder, PortfolioSort } from "../../engine/types";
import { formatDate, formatSize } from "../panels/format";

export const isPdf = (file: PortfolioFile) => file.mimeType === "application/pdf" || /\.pdf$/i.test(file.name);

const PICTURES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", bmp: "image/bmp", svg: "image/svg+xml", webp: "image/webp" };
const extensionOf = (name: string) => (name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "");

/** How a file can be looked at in a dialog, or null when it cannot be. */
export function previewKind(file: PortfolioFile): { picture: string } | "text" | null {
  const extension = extensionOf(file.name);
  if (PICTURES[extension]) return { picture: PICTURES[extension] };
  if (/^(txt|csv|md|log|json|xml|htm|html|ini|yaml|yml)$/.test(extension)) return "text";
  return null;
}

/** Kinds of file the system would run rather than show. */
export const isProgram = (name: string) => /\.(exe|com|bat|cmd|msi|scr|pif|cpl|js|jse|vbs|vbe|wsf|ps1|jar|sh|app|command|lnk|reg|hta)\s*\.?$/i.test(name);

/**
 * A name to suggest when writing to disk. It comes from the document, so
 * anything that could point at another folder or disguise the file's type is
 * dropped.
 */
export function safeName(name: string): string {
  const base = name
    .split(/[\\/]/)
    .pop()!
    .replace(/[\p{Cc}\p{Cf}<>:"|?*]/gu, "")
    .trim()
    .replace(/[. ]+$/, "");
  if (!base) return "file";
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(base) ? `_${base}` : base;
}

/** The folders from the top down to the one given. */
export function folderChain(folders: PortfolioFolder[], id: number | null): PortfolioFolder[] {
  const chain: PortfolioFolder[] = [];
  for (let at = id; at !== null; ) {
    const folder = folders.find((f) => f.id === at);
    if (!folder || chain.includes(folder)) break;
    chain.unshift(folder);
    at = folder.parent;
  }
  return chain;
}

/** What a file has in a column, as something to compare; null when it has nothing. */
function sortValue(file: PortfolioFile, field: PortfolioField): string | number | null {
  switch (field.kind) {
    case "fileName": return file.name;
    case "description": return file.description || null;
    case "size": return file.size;
    case "compressedSize": return file.compressedSize;
    case "created": return file.created;
    case "modified": return file.modified;
    default: return file.values[field.key]?.value ?? null;
  }
}

/** What a column shows for a file. */
export function cellText(file: PortfolioFile, field: PortfolioField): string {
  const value = sortValue(file, field);
  const prefix = file.values[field.key]?.prefix ?? "";
  if (value === null) return prefix;
  if (field.kind === "size" || field.kind === "compressedSize") return formatSize(value as number);
  if (field.kind === "created" || field.kind === "modified" || field.kind === "date") return prefix + (formatDate(value as string) ?? "");
  return prefix + String(value);
}

/** The files in the order the sort asks for; ones with nothing in a column come last. */
export function sortFiles(files: PortfolioFile[], schema: PortfolioField[], sort: PortfolioSort[]): PortfolioFile[] {
  const by = sort.flatMap(({ key, ascending }) => {
    const field = schema.find((f) => f.key === key);
    return field ? [{ field, way: ascending ? 1 : -1 }] : [];
  });
  return [...files].sort((a, b) => {
    for (const { field, way } of by) {
      const [x, y] = [sortValue(a, field), sortValue(b, field)];
      if (x === y) continue;
      if (x === null) return 1;
      if (y === null) return -1;
      const order = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
      if (order) return order * way;
    }
    return 0;
  });
}
