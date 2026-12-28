/// Where form-run.ts and form-edit.ts call out for the scripts they do not
/// understand. They hold no more of the scripting than this: the engine sets
/// a runner for the length of an edit (see scripts.ts), and with none set, a
/// custom script is left alone, as it always was.
import type * as MuPDF from "mupdf";

type Doc = MuPDF.PDFDocument;

export interface CustomScripts {
  /** Put a value about to be set through the field's own keystroke and validate scripts: the value to set, or a throw when they refuse it. */
  commit(doc: Doc, name: string, value: string): string;
  /** Run the field's own calculate script: the new value (null to leave the field), and whether the script changed other fields. */
  calculate(doc: Doc, name: string, value: string): { value: string | null; wrote: boolean };
  /** What the field's own format script shows for a value; null when it has none. */
  format(doc: Doc, name: string, value: string): { text: string; red: boolean } | null;
}

let current: CustomScripts | null = null;

export const customScripts = (): CustomScripts | null => current;

/** Run `work` with `scripts` answering for custom scripts. */
export function withCustomScripts<T>(scripts: CustomScripts, work: () => T): T {
  const before = current;
  current = scripts;
  try {
    return work();
  } finally {
    current = before;
  }
}
