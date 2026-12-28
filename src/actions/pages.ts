/// Page choices written as text, such as "1-3, 7, 10-" or "last". One action
/// is run on documents of many lengths, so pages a document does not have are
/// left out rather than refused.

const ITEM = /^(last|\d+)(?:\s*-\s*(last|\d*))?$/i;

/** What is wrong with a page choice as written; null when it can be used. Empty means every page. */
export function pagesProblem(text: string): string | null {
  for (const item of text.split(",").map((s) => s.trim()).filter(Boolean)) {
    const match = ITEM.exec(item);
    if (!match || match[1] === "0" || match[2] === "0") return `"${item}" is not a page or a range of pages`;
  }
  return null;
}

/** The pages chosen out of `count`, counted from 0, in order. */
export function choosePages(text: string, count: number): number[] {
  const problem = pagesProblem(text);
  if (problem) throw new Error(problem);
  const items = text.split(",").map((s) => s.trim()).filter(Boolean);
  if (!items.length) return Array.from({ length: count }, (_, i) => i);
  const chosen = new Set<number>();
  const number = (s: string) => (s.toLowerCase() === "last" ? count : Number(s));
  for (const item of items) {
    const [, first, second] = ITEM.exec(item)!;
    const from = number(first);
    const to = second === undefined ? from : second === "" ? count : number(second);
    for (let n = from; n <= Math.min(to, count); n++) chosen.add(n - 1);
  }
  return [...chosen].filter((i) => i >= 0).sort((a, b) => a - b);
}
