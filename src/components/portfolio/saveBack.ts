/// Putting a member opened in a tab of its own back into the portfolio it
/// came from, which is another tab's document.
import type { EngineClient } from "../../engine/client";
import type { DocInfo, PortfolioFile, PortfolioInfo } from "../../engine/types";
import type { SaveBack } from "../../platform/files";

/** The portfolio's tab, as it is at the time of asking. */
export interface Home {
  /** False once the tab has been closed, and its engine with it. */
  open(): boolean;
  engine: EngineClient;
  /** Take on the portfolio's new state after a change to it. */
  changed(info: DocInfo): void;
  name(): string;
}

/** A fingerprint of a file's contents, so that copies need not be kept. */
const digest = async (bytes: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)).join(",");

/**
 * The way back for a member just opened: `file` of the portfolio `info`, whose
 * contents are `bytes`.
 *
 * A file's id lasts only until it is renamed or moved, so it is known by its
 * contents too: what it held when opened, and what has been put back since (an
 * undo in the portfolio brings an earlier one of those back). A file that holds
 * something else by now is not written over.
 */
export async function saveBackTo(home: Home, info: PortfolioInfo, file: PortfolioFile, bytes: Uint8Array): Promise<SaveBack> {
  let id = file.id;
  const known = new Set([await digest(bytes)]);
  const read = async (of: string) => (await home.engine.call("portfolioFileBytes", [of]))[0];
  const holds = async (of: PortfolioFile) => known.has(await digest(await read(of.id)));
  // With a twin from the start, contents cannot say which of the two was meant once the id is lost.
  let twin = false;
  for (const other of info.files) if (other.id !== file.id && other.size === file.size) twin ||= await holds(other);

  /** The file as the portfolio now has it, or why it cannot be written to. */
  const find = async (): Promise<PortfolioFile | string> => {
    if (!home.open()) return "The portfolio that contained this file is closed.";
    const now = await home.engine.call("portfolio");
    if (!now.isPortfolio) return "The document that contained this file is no longer a portfolio.";
    const there = now.files.find((f) => f.id === id);
    if (there && (await holds(there))) return there;
    if (!twin) {
      // Renamed or moved: the one file with these contents, made when this one was.
      const moved: PortfolioFile[] = [];
      for (const other of now.files) if (other.created === file.created && (await holds(other))) moved.push(other);
      if (moved.length === 1) return moved[0];
    }
    return there ? `${file.name} changed in the portfolio after you opened it.` : `${file.name} was removed from the portfolio or changed there after you opened it.`;
  };

  return {
    async gone() {
      const found = await find();
      return typeof found === "string" ? found : null;
    },
    async put(next) {
      const found = await find();
      if (typeof found === "string") throw new Error(found);
      id = found.id;
      const print = await digest(next);
      // Saved without a change: the portfolio is left as it is, with nothing to undo.
      if (print === (await digest(await read(id)))) return `${found.name} in ${home.name()} is already the same as this file.`;
      home.changed(await home.engine.call("portfolioReplaceFile", id, { bytes: next }));
      known.add(print);
      return `The program saved ${found.name} into ${home.name()}. You must still save the portfolio. The change is not on disk.`;
    },
  };
}
