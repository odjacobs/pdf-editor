import { INVALID_VALUE } from "../engine/types";

/** Why something failed, in words. The desktop shell reports a failure as plain text, the page as an Error. A value a form field refused comes with a marker in front, which is taken off. */
export const reason = (err: unknown): string => {
  const said = typeof err === "string" ? err : err instanceof Error ? err.message : String(err ?? "it failed for no stated reason");
  return said.startsWith(INVALID_VALUE) ? said.slice(INVALID_VALUE.length).trim() : said;
};
