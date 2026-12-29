import { useEffect, useRef, useState } from "react";
import type { Feature, FeatureArgs } from "./feature";
import { ColumnsDialog, CreateDialog, DetailsDialog, MoveDialog, PreviewDialog } from "../components/portfolio/dialogs";
import { PortfolioPanel, type Picked, type PortfolioActions } from "../components/portfolio/PortfolioPanel";
import { saveBackTo, type Home } from "../components/portfolio/saveBack";
import { folderChain, isPdf, isProgram, previewKind, safeName } from "../components/portfolio/portfolio";
import type { DocInfo, PortfolioFile, PortfolioInfo, PortfolioNewFile } from "../engine/types";
import { chooseFolder, chooseSaveTarget, folderName, pickAnyFile, pickFiles, writeInFolder, writePdf, type FileData } from "../platform/files";

type Shown =
  | { kind: "create" }
  | { kind: "details"; file: PortfolioFile }
  | { kind: "columns" }
  | { kind: "move"; picked: Picked }
  | { kind: "preview"; file: PortfolioFile; bytes: Uint8Array; picture?: string };

/** How many files' contents are asked for at once when extracting many. */
const BATCH = 20;

const readFiles = (files: File[]): Promise<PortfolioNewFile[]> =>
  Promise.all(files.map(async (file) => ({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()), modified: new Date(file.lastModified).toISOString() })));

const blobOf = (bytes: Uint8Array, type = "") => new Blob([bytes as Uint8Array<ArrayBuffer>], { type });

/** Whether a portfolio's first document is opened in a tab without being asked for. Off unless turned on. */
const OPEN_FIRST = "portfolio.openFirst";
const openFirstSetting = () => {
  try {
    return localStorage.getItem(OPEN_FIRST) === "yes";
  } catch {
    return false;
  }
};

/** Portfolios: a PDF that is a collection of files. */
export function usePortfolio({ engine, dialogs, doc, busy, run, applyInfo, selection, openFile, panel, showPanel }: FeatureArgs): Feature {
  const [loaded, setLoaded] = useState<{ info: PortfolioInfo; revision: number; data: FileData } | null>(null);
  const [shown, setShown] = useState<Shown | null>(null);
  const [folder, setFolder] = useState<number | null>(null);
  /** The file whose panel has been brought up, so that it is done once for each document opened. */
  const introduced = useRef<FileData | null>(null);
  const [openFirst, setOpenFirst] = useState(openFirstSetting);
  /** This tab as it is now, for the tabs of its members, which outlive a render and may outlive it. */
  const live = useRef({ open: true, applyInfo, selection, name: "" });
  Object.assign(live.current, { applyInfo, selection, name: doc?.name ?? "" });
  useEffect(() => {
    live.current.open = true;
    return () => void (live.current.open = false);
  }, []);
  const revision = doc?.revision;
  const data = doc?.data;

  useEffect(() => {
    if (revision === undefined || !data) return setLoaded(null);
    let stale = false;
    engine.call("portfolio").then(
      (info) => !stale && setLoaded({ info, revision, data }),
      () => !stale && setLoaded(null),
    );
    return () => {
      stale = true;
    };
  }, [engine, revision, data]);

  const info = doc && loaded ? loaded.info : null;

  useEffect(() => {
    if (!loaded || loaded.revision !== 0 || introduced.current === loaded.data) return;
    introduced.current = loaded.data;
    const { isPortfolio, view, initial, files } = loaded.info;
    const first = files.find((f) => f.id === initial);
    setFolder(first?.folder ?? null);
    if (!isPortfolio) return;
    // With only the cover page asked for, a first document is still offered, and the panel is where.
    if (view !== "hidden" || (first && isPdf(first))) showPanel("portfolio");
    if (first && isPdf(first) && openFirstSetting()) actions.open(first);
  }, [loaded]); // eslint-disable-line react-hooks/exhaustive-deps

  // A folder that is gone, after a removal or an undo, is left for the top.
  const here = info?.folders.some((f) => f.id === folder) ? folder : null;

  const close = () => setShown(null);
  const told = (title: string, message: string) => dialogs.choose({ title, message, buttons: [{ id: "ok", label: "OK", kind: "primary" }] });
  const edit = (call: () => Promise<DocInfo>) => run(async () => applyInfo(await call(), { select: [...selection], keepAnnotation: true }), true);
  const contents = async (id: string) => (await engine.call("portfolioFileBytes", [id]))[0];

  /** Ask before putting on disk something that would run when opened. */
  const sure = async (names: string[]) => {
    const programs = names.filter(isProgram);
    if (!programs.length) return true;
    const choice = await dialogs.choose({
      title: "This can be a program",
      message: `${programs.slice(0, 5).join(", ")} can run code on your computer. Save only if you trust the source of this document.`,
      buttons: [
        { id: "cancel", label: "Cancel", kind: "primary" },
        { id: "save", label: "Save anyway" },
      ],
    });
    return choice === "save";
  };

  const saveOne = (file: PortfolioFile) =>
    run(async () => {
      if (!(await sure([file.name]))) return;
      const name = safeName(file.name);
      // Where to save is asked first: a browser lets a page ask only straight after a click.
      const target = await chooseSaveTarget(name, true);
      if (!target) return;
      await writePdf(blobOf(await contents(file.id)), name, target);
    });

  /** Write files into a chosen folder, with the portfolio's folders made in it; downloads have none, so there the folder goes into the name. */
  const saveMany = (files: PortfolioFile[]) =>
    run(async () => {
      if (!info || !(await sure(files.map((f) => f.name)))) return;
      const into = await chooseFolder();
      if (!into) return;
      for (let from = 0; from < files.length; from += BATCH) {
        const some = files.slice(from, from + BATCH);
        const all = await engine.call("portfolioFileBytes", some.map((f) => f.id));
        for (const [i, file] of some.entries()) {
          const folders = folderChain(info.folders, file.folder).map((f) => f.name);
          if (into === "downloads") await writeInFolder(into, safeName([...folders, file.name].join(" - ")), all[i]);
          else await writeInFolder(into, safeName(file.name), all[i], folders.map(safeName));
        }
      }
      await told("Files extracted", `The program saved ${files.length === 1 ? "1 file" : `${files.length} files`} in ${folderName(into)}.`);
    }, true);

  const actions: PortfolioActions = {
    addFiles(to, dropped) {
      void (async () => {
        const files = dropped ?? (await pickFiles());
        if (files.length) await edit(async () => engine.call("portfolioAddFiles", await readFiles(files), to));
      })();
    },
    newFolder(parent) {
      void (async () => {
        const name = await dialogs.askText({ title: "New folder", message: "Type a name for the folder.", label: "Name" });
        if (name?.trim()) await edit(() => engine.call("portfolioAddFolder", name, parent));
      })();
    },
    open(file) {
      const kind = previewKind(file);
      if (isPdf(file)) {
        void run(async () => {
          const bytes = await contents(file.id);
          const home: Home = {
            open: () => live.current.open,
            engine,
            changed: (next) => live.current.applyInfo(next, { select: [...live.current.selection], keepAnnotation: true }),
            name: () => live.current.name,
          };
          openFile({ name: file.name, data: blobOf(bytes, "application/pdf"), back: await saveBackTo(home, info!, file, bytes) });
        });
      }
      else if (kind) void run(async () => setShown({ kind: "preview", file, bytes: await contents(file.id), picture: kind === "text" ? undefined : kind.picture }));
      else void saveOne(file);
    },
    rename(picked) {
      void (async () => {
        const file = info?.files.find((f) => f.id === picked.files[0]);
        const target = info?.folders.find((f) => f.id === picked.folders[0]);
        const old = file?.name ?? target?.name;
        if (old === undefined) return;
        const name = await dialogs.askText({ title: "Rename", message: `Type a new name for ${old}.`, label: "Name", initial: old });
        if (!name?.trim() || name === old) return;
        await edit(() => (file ? engine.call("portfolioRenameFile", file.id, name) : engine.call("portfolioRenameFolder", target!.id, name)));
      })();
    },
    details: (file) => setShown({ kind: "details", file }),
    replace(file) {
      void (async () => {
        const picked = await pickAnyFile();
        if (!picked) return;
        // The file keeps its name, and so what kind it is taken to be.
        const [{ bytes, modified }] = await readFiles([picked]);
        await edit(() => engine.call("portfolioReplaceFile", file.id, { bytes, modified }));
      })();
    },
    first: (file) => void edit(() => engine.call("portfolioSetInitial", file?.id ?? null)),
    move: (picked) => setShown({ kind: "move", picked }),
    remove(picked) {
      void (async () => {
        const count = picked.files.length + picked.folders.length;
        if (!count) return;
        const one = count === 1 ? (info?.files.find((f) => f.id === picked.files[0])?.name ?? info?.folders.find((f) => f.id === picked.folders[0])?.name) : null;
        const choice = await dialogs.choose({
          title: "Delete from the portfolio",
          message: `Delete ${one ?? `these ${count} ${!picked.folders.length ? "files" : picked.files.length ? "files and folders" : "folders"}`}?${picked.folders.length ? " The program also deletes the contents of each folder." : ""}`,
          buttons: [
            { id: "delete", label: "Delete", kind: "destructive" },
            { id: "cancel", label: "Cancel" },
          ],
        });
        if (choice === "delete") await edit(() => engine.call("portfolioRemove", picked.files, picked.folders));
      })();
    },
    extract(picked) {
      if (!info) return;
      const inside = (id: number | null) => folderChain(info.folders, id).some((f) => picked.folders.includes(f.id));
      const files = info.files.filter((f) => picked.files.includes(f.id) || inside(f.folder));
      if (files.length === 1 && !picked.folders.length) void saveOne(files[0]);
      else if (files.length) void saveMany(files);
      else void told("No files to extract", "The selection contains no files.");
    },
    extractAll: () => void (info && saveMany(info.files)),
    columns: () => setShown({ kind: "columns" }),
    make: () => void edit(() => engine.call("portfolioMake")).then((done) => done && showPanel("portfolio")),
  };

  const chooseOpenFirst = (on: boolean) => {
    setOpenFirst(on);
    try {
      localStorage.setItem(OPEN_FIRST, on ? "yes" : "no");
    } catch {
      // Kept for this run only.
    }
  };

  const create = (files: File[], title: string) =>
    run(async () => {
      const bytes = await engine.call("portfolioCreate", await readFiles(files), title);
      close();
      openFile({ name: `${safeName(title)}.pdf`, data: blobOf(bytes, "application/pdf") });
    }, true);

  const element =
    shown?.kind === "create" ? (
      <CreateDialog pick={() => pickFiles()} onCreate={(files, title) => void create(files, title)} onClose={close} />
    ) : shown?.kind === "details" && info ? (
      <DetailsDialog
        info={info}
        file={shown.file}
        onApply={(details) => {
          close();
          if (details.description !== undefined || details.values) void edit(() => engine.call("portfolioSetDetails", shown.file.id, details));
        }}
        onClose={close}
      />
    ) : shown?.kind === "columns" && info ? (
      <ColumnsDialog
        info={info}
        onApply={(fields, sort, view) => {
          close();
          void (async () => {
            const same = !sort && JSON.stringify(fields) === JSON.stringify(info.schema);
            const shows = view === info.view ? undefined : view;
            if (!same) await edit(() => engine.call("portfolioSetSchema", fields, sort, shows));
            else if (shows) await edit(() => engine.call("portfolioSetView", shows));
          })();
        }}
        onClose={close}
      />
    ) : shown?.kind === "move" && info ? (
      <MoveDialog
        info={info}
        moving={shown.picked.folders}
        onMove={(to) => {
          close();
          void edit(() => engine.call("portfolioMove", shown.picked.files, shown.picked.folders, to));
        }}
        onClose={close}
      />
    ) : shown?.kind === "preview" ? (
      <PreviewDialog name={shown.file.name} bytes={shown.bytes} picture={shown.picture} onSave={() => void saveOne(shown.file)} onClose={close} />
    ) : null;

  return {
    settings: [{ group: "Portfolios", label: "Open the first document automatically", description: "When you open a portfolio, the program opens its first PDF in a new tab.", value: openFirst, onChange: chooseOpenFirst }],
    menu: [
      { label: "Create a portfolio…", isDisabled: busy, onClick: () => setShown({ kind: "create" }) },
      info?.isPortfolio
        ? { label: "Convert this portfolio to an ordinary PDF", isDisabled: busy, onClick: () => void edit(() => engine.call("portfolioUnmake")) }
        : { label: "Convert this document to a portfolio", isDisabled: busy || !doc, onClick: actions.make },
      { label: "Show portfolio", isDisabled: !info?.isPortfolio, onClick: () => showPanel("portfolio") },
    ],
    element,
    panels:
      doc && (info?.isPortfolio || panel === "portfolio")
        ? [
            {
              id: "portfolio",
              label: "Portfolio",
              render: () => <PortfolioPanel engine={engine} info={info} revision={loaded?.revision ?? 0} busy={busy} folder={here} onFolder={setFolder} actions={actions} openFirst={openFirst} onOpenFirst={chooseOpenFirst} />,
            },
          ]
        : [],
  };
}
