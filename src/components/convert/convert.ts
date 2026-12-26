/** What the convert dialogs share: sizes in words, and turning a choice of pages into their numbers. */
import type { PageRange } from "../../engine/types";
import { inRange } from "../organize/helpers";

export const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;

/** A size in bytes as people say it: 812 bytes, 14.2 KB, 3.1 MB. */
export function sizeText(bytes: number): string {
  if (bytes < 1000) return plural(bytes, "byte");
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** The pages a choice stands for, counted from 0, in order. */
export function pagesOf(ranges: PageRange[], pageCount: number): number[] {
  const pages: number[] = [];
  for (let i = 0; i < pageCount; i++) if (ranges.some((range) => inRange(range, i))) pages.push(i);
  return pages;
}

/** Pages as people number them: "pages 1, 2, 5". */
export const pageList = (pages: number[]) => `${pages.length === 1 ? "page" : "pages"} ${pages.map((p) => p + 1).join(", ")}`;
