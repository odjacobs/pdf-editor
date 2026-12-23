/** Why something failed, in words. The desktop shell reports a failure as plain text, the page as an Error. */
export const reason = (err: unknown): string =>
  typeof err === "string" ? err : err instanceof Error ? err.message : String(err ?? "it failed for no stated reason");
