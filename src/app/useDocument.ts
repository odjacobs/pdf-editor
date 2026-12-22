import { useState } from "react";
import type { Dialogs } from "../components/Dialog";
import type { EngineClient } from "../engine/client";
import { PASSWORD_REQUIRED, type DocInfo, type PageInfo } from "../engine/types";
import {
  chooseSaveTarget,
  ensureWritable,
  pickPdf,
  writeSave,
  type FileData,
  type FileHandle,
  type OpenedFile,
  type SaveTarget,
} from "../platform/files";

export interface OpenDoc {
  name: string;
  handle?: FileHandle;
  /** The file as it was opened or last written. */
  data: FileData;
  pages: PageInfo[];
  canUndo: boolean;
  canRedo: boolean;
  /** Bumped on every edit so page canvases re-render. */
  revision: number;
  /** The document has edits since it was last opened or saved. */
  dirty: boolean;
  /** A save was produced but could not be written to disk. */
  unwritten: boolean;
}

/** Run `attempt`, prompting for a password for as long as the engine asks for one. */
export async function withPassword<T>(
  dialogs: Dialogs,
  name: string,
  attempt: (password?: string) => Promise<T>,
): Promise<T | null> {
  let password: string | undefined;
  for (;;) {
    try {
      return await attempt(password);
    } catch (err) {
      if ((err as Error).message !== PASSWORD_REQUIRED) throw err;
      const entered = await dialogs.askPassword({
        title: password === undefined ? "Password required" : "Wrong password",
        message: `Enter the password for ${name}.`,
      });
      if (entered === null) return null;
      password = entered;
    }
  }
}

interface Events {
  /** A document has just been opened. */
  opened: () => void;
  /** The engine reported the document's state during a save. */
  saved: (info: DocInfo) => void;
}

/**
 * The open document: what the UI knows of it, opening it, saving it, and
 * the error bar and busy state that user actions share.
 */
export function useDocument(engine: EngineClient, dialogs: Dialogs, on: Events) {
  const [doc, setDoc] = useState<OpenDoc | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const unsaved = !!doc && (doc.dirty || doc.unwritten);

  /** Run a user action, showing any failure in the error bar. */
  const run = async (task: () => Promise<void>, showBusy = false): Promise<boolean> => {
    setError(null);
    if (showBusy) setBusy(true);
    try {
      await task();
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      if (showBusy) setBusy(false);
    }
  };

  /** Take on the pages and history the engine reports after an edit. */
  const applyDoc = (info: DocInfo) =>
    setDoc(
      (d) =>
        d && {
          ...d,
          pages: info.pages,
          canUndo: info.canUndo,
          canRedo: info.canRedo,
          dirty: info.dirty,
          revision: d.revision + 1,
        },
    );

  const load = (file: OpenedFile) =>
    run(async () => {
      const info = await withPassword(dialogs, file.name, (password) => engine.call("open", file.data, password));
      if (!info) return;
      setDoc({
        name: file.name,
        handle: file.handle,
        data: file.data,
        pages: info.pages,
        canUndo: info.canUndo,
        canRedo: info.canRedo,
        revision: 0,
        dirty: info.dirty,
        unwritten: false,
      });
      on.opened();
    }, true);

  /**
   * Check it is fine to drop the current document, offering to save unsaved
   * changes first. Resolves to false if the user wants to stay.
   */
  const confirmDiscard = async (): Promise<boolean> => {
    if (!doc || !unsaved) return true;
    const choice = await dialogs.choose({
      title: "Unsaved changes",
      message: `Save changes to ${doc.name}?`,
      buttons: [
        { id: "save", label: "Save", kind: "primary" },
        { id: "discard", label: "Don't save" },
        { id: "cancel", label: "Cancel" },
      ],
    });
    if (choice === "save") return save();
    return choice === "discard";
  };

  const open = () =>
    run(async () => {
      if (!(await confirmDiscard())) return;
      const file = await pickPdf();
      if (file) await load(file);
    });

  /** Resolves to true once the document has been written to disk. */
  const save = async (saveAs = false, optimize = false): Promise<boolean> => {
    let written = false;
    const ok = await run(async () => {
      if (!doc) return;
      // Settle where the file goes first: the pickers and permission prompt
      // must come straight from the click, and a canceled dialog should cost
      // nothing.
      let target: SaveTarget | null;
      if (doc.handle && !saveAs) {
        if (!(await ensureWritable(doc.handle))) return;
        target = doc.handle;
      } else {
        target = await chooseSaveTarget(doc.name);
      }
      if (!target) return;
      const name = target === "download" ? doc.name : target.name;
      const result = await engine.call("save", { optimize });
      on.saved(result.info);
      // No page is drawn from the file while it is written and taken up again.
      // A document held in memory is not drawn from its file, and need not wait.
      const still = result.reread === "none" ? <T,>(work: () => Promise<T>) => work() : engine.whileStill.bind(engine);
      await still(async () => {
        let onDisk: FileData | null;
        try {
          onDisk = await writeSave(result, name, target, doc.data, doc.handle);
        } catch (err) {
          setDoc((d) => d && { ...d, unwritten: true });
          throw new Error(`Could not write ${name}: ${(err as Error).message}`);
        }
        setDoc(
          (d) =>
            d && {
              ...d,
              name,
              handle: target === "download" ? d.handle : target,
              data: onDisk ?? d.data,
              unwritten: false,
            },
        );
        written = true;
        // A large document is read from its file as needed, and the file has
        // just changed under it.
        if (onDisk && result.reread === "same") await engine.call("rebase", onDisk);
        if (onDisk && result.reread === "replaced") on.saved(await engine.call("rebase", onDisk, true));
      });
    }, true);
    return ok && written;
  };

  return { doc, unsaved, error, setError, busy, run, applyDoc, load, open, save, confirmDiscard };
}
