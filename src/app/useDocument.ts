import { useState } from "react";
import { reason } from "./reason";
import type { Dialogs } from "../components/Dialog";
import type { EngineClient } from "../engine/client";
import { PASSWORD_REQUIRED, type DocInfo, type PageInfo, type SignRequest } from "../engine/types";
import {
  chooseSaveTarget,
  ensureWritable,
  opened,
  savedWhole,
  writeSave,
  type FileData,
  type FileHandle,
  type OpenedFile,
  type SaveBack,
  type SaveTarget,
} from "../platform/files";
import { isSignable, signFile, type Signed } from "../platform/sign";

export interface OpenDoc {
  name: string;
  handle?: FileHandle;
  /** Where Save puts it back, for a document that came out of another one. */
  back?: SaveBack;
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
      if (reason(err) !== PASSWORD_REQUIRED) throw err;
      const entered = await dialogs.askPassword({
        title: password === undefined ? "Password necessary" : "Incorrect password",
        message: `Type the password for ${name}.`,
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
  /** The document is about to be saved or closed, or has been saved: true when its own script for that changed it. */
  trigger: (trigger: "WC" | "WS" | "DS") => Promise<boolean>;
}

/**
 * The open document: what the UI knows of it, opening it, saving it, and
 * the error bar and busy state that user actions share.
 */
export function useDocument(engine: EngineClient, dialogs: Dialogs, on: Events) {
  const [doc, setDoc] = useState<OpenDoc | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Something the user should know about what was just done, which is not a failure. */
  const [notice, setNotice] = useState<string | null>(null);
  const unsaved = !!doc && (doc.dirty || doc.unwritten);

  /** Run a user action, showing any failure in the error bar. */
  const run = async (task: () => Promise<void>, showBusy = false): Promise<boolean> => {
    setError(null);
    setNotice(null);
    if (showBusy) setBusy(true);
    try {
      await task();
      return true;
    } catch (err) {
      setError(reason(err));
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
      // The document this one takes the place of is closed first.
      if (doc) await on.trigger("WC");
      const info = await withPassword(dialogs, file.name, (password) => engine.call("open", file.data, password));
      if (!info) return;
      setDoc({
        name: file.name,
        handle: file.handle,
        back: file.back,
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
    if (!doc) return true;
    // The document's own script for closing runs first; what it changes is asked about like any other change.
    const changed = await on.trigger("WC");
    if (!unsaved && !changed) return true;
    const choice = await dialogs.choose({
      title: "Unsaved changes",
      message: `Save changes to ${doc.name}?`,
      buttons: [
        { id: "save", label: "Save", kind: "primary" },
        { id: "discard", label: "Do not save" },
        { id: "cancel", label: "Cancel" },
      ],
    });
    if (choice === "save") return save();
    return choice === "discard";
  };

  /**
   * Write the document out. Resolves to where it now is (a download leaves
   * that as it was), or to null when the user backed out.
   */
  const store = async (saveAs: boolean, optimize: boolean): Promise<{ handle?: FileHandle; data: FileData; name: string } | null> => {
    if (!doc) return null;
    // Settle where the file goes first: the pickers and permission prompt
    // must come straight from the click, and a canceled dialog should cost
    // nothing.
    let back = saveAs ? undefined : doc.back;
    const why = back && (await back.gone());
    if (why) {
      // The button pressed here is also the click that the file picker wants.
      const choice = await dialogs.choose({
        title: "The program cannot save this file back",
        message: `${why} Save ${doc.name} as a separate file?`,
        buttons: [
          { id: "save", label: "Save as…", kind: "primary" },
          { id: "cancel", label: "Cancel" },
        ],
      });
      if (choice !== "save") return null;
      back = undefined;
      saveAs = true;
    }
    // Nothing is picked for a document that goes back where it came from.
    let target: SaveTarget | null = null;
    if (!back) {
      if (doc.handle && !saveAs) {
        if (!(await ensureWritable(doc.handle))) return null;
        target = doc.handle;
      } else {
        target = await chooseSaveTarget(doc.name);
      }
      if (!target) return null;
    }
    const name = !target || target === "download" ? doc.name : target.name;
    // What the will-save script changes goes into the file being saved.
    await on.trigger("WS");
    const result = await engine.call("save", { optimize });
    on.saved(result.info);
    // No page is drawn from the file while it is written and taken up again.
    // A document held in memory is not drawn from its file, and need not wait.
    const still = result.reread === "none" ? <T,>(work: () => Promise<T>) => work() : engine.whileStill.bind(engine);
    const written = await still(async () => {
      let onDisk: FileData | null;
      try {
        if (target) onDisk = await writeSave(result, name, target, doc.data, doc.handle);
        else {
          // It came out of another document, so it is held in memory.
          onDisk = savedWhole(result, doc.data as Blob);
          setNotice(await back!.put(new Uint8Array(await onDisk.arrayBuffer())));
        }
      } catch (err) {
        setDoc((d) => d && { ...d, unwritten: true });
        throw new Error(`The program cannot ${target ? `write ${name}` : `save ${name} back`}: ${reason(err)}`);
      }
      const handle = !target || target === "download" ? doc.handle : target;
      const data = onDisk ?? doc.data;
      // A file of its own now (`back` is unset by Save As), it goes back nowhere.
      setDoc((d) => d && { ...d, name, handle, back, data, unwritten: false });
      // A large document is read from its file as needed, and the file has
      // just changed under it.
      if (onDisk && result.reread === "same") await engine.call("rebase", onDisk);
      if (onDisk && result.reread === "replaced") on.saved(await engine.call("rebase", onDisk, true));
      return { handle, data, name };
    });
    return written;
  };

  /**
   * Before something that has the whole file written afresh: a signature
   * covers the file byte for byte, so none in it would hold afterwards.
   * Resolves to false when the user would sooner keep them.
   */
  const confirmRewrite = async (what: string): Promise<boolean> => {
    const count = (await engine.call("signatures")).length;
    if (!count) return true;
    const choice = await dialogs.choose({
      title: "This document is signed",
      message: `${what} makes the program write the whole file again when you save it. ${count === 1 ? "The signature" : `The ${count} signatures`} will then not be valid.`,
      buttons: [
        { id: "go", label: "Continue", kind: "primary" },
        { id: "cancel", label: "Cancel" },
      ],
    });
    return choice === "go";
  };

  /** Resolves to true once the document has been written to disk. */
  const save = async (saveAs = false, optimize = false): Promise<boolean> => {
    let written = false;
    const ok = await run(async () => {
      if (optimize && !(await confirmRewrite("An optimized save"))) return;
      written = !!(await store(saveAs, optimize));
      if (written) await on.trigger("DS");
    }, true);
    return ok && written;
  };

  /**
   * Sign the document with a certificate. It is saved first if it has to
   * be; then room for the signature is added to the file, and native code
   * signs it where it lies. Resolves to null when the user backed out of
   * saving. Throws when the signature could not be made: the file is then
   * as it was before.
   */
  const sign = async (request: SignRequest, identity: string, tsaUrl: string | null): Promise<Signed | null> => {
    if (!doc) return null;
    let at: { handle?: FileHandle; data: FileData; name: string } = doc;
    let storedFirst = false;
    if (unsaved || !isSignable(doc.handle)) {
      storedFirst = true;
      // A member of a portfolio needs a file of its own to be signed.
      const stored = await store(!!doc.back, false);
      if (!stored) return null;
      at = stored;
    }
    const file = at.handle;
    if (!isSignable(file)) throw new Error("To sign a document, you must use the desktop program and a file on this computer");
    const prepared = await engine.call("prepareSignature", request);
    on.saved(prepared.info);
    return engine.whileStill(async () => {
      let signed: Signed;
      try {
        const { tail, offset } = prepared;
        await writeSave(offset ? { append: { offset, tail } } : { bytes: tail }, at.name, file, at.data, file);
        signed = await signFile(file, prepared.byteRange, prepared.contents, identity, tsaUrl);
      } catch (err) {
        // No signature was made: the room left for it comes out of the file again.
        const before = await engine.call("abandonSignature");
        on.saved(before.info);
        const restored = await writeSave(before, at.name, file, at.data, file).catch(() => null);
        if (restored && before.reread === "same") await engine.call("rebase", restored);
        setDoc((d) => d && { ...d, data: restored ?? d.data, unwritten: !restored });
        throw err;
      }
      // A signature cannot be undone, so the history starts again from the signed file.
      const onDisk = (await opened(file)).data;
      setDoc((d) => d && { ...d, data: onDisk, unwritten: false });
      on.saved(await engine.call("rebase", onDisk, true));
      return signed;
    }).then(async (signed) => {
      // After the signing, not between the save and it: a did-save script's change would leave the file to be saved again first.
      if (storedFirst) await on.trigger("DS");
      return signed;
    });
  };

  return { doc, unsaved, error, setError, notice, setNotice, busy, run, applyDoc, load, save, sign, confirmDiscard, confirmRewrite };
}
