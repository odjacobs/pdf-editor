import { useEffect, useRef, useState } from "react";
import type { Feature, FeatureArgs } from "./feature";
import { BUILT_IN, copyAction, exportActions, importActions, newAction, newId } from "../actions/actions";
import { logCsv, logText } from "../actions/log";
import { runOnFiles, runOnOpen, type RunHost, type Sink } from "../actions/runner";
import type { Action } from "../actions/types";
import { workerEngine } from "../actions/worker";
import { ActionsDialog } from "../components/actions/ActionsDialog";
import { EditorDialog } from "../components/actions/EditorDialog";
import { RunDialog, type RunRequest, type RunState } from "../components/actions/RunDialog";
import { loadActions, storeActions } from "../components/actions/store";
import { openReader } from "../ocr/reader";
import type { BatchFile } from "../platform/batch";
import { chooseFolder, chooseSaveTarget, folderName, pickAnyFile, writeInFolder, writePdf, type Folder } from "../platform/files";
import { reason } from "./reason";

type Shown = { kind: "list"; problem?: string } | { kind: "edit"; action: Action } | { kind: "run"; action: Action; state: RunState | null };

/** The steps that make files besides changing the document, for which a run on the open document needs somewhere to put them. */
const MAKES_FILES = ["export", "exportFormData", "exportComments", "split", "optimize", "standard"];

/** Batch actions: a list of steps run on one document or many. */
export function useActions({ engine, dialogs, doc, busy, run, applyInfo, selection }: FeatureArgs): Feature {
  const [shown, setShown] = useState<Shown | null>(null);
  const [own, setOwn] = useState<Action[]>([]);
  const stop = useRef(false);
  // A closed tab's run does not go on unseen.
  useEffect(() => () => void (stop.current = true), []);

  const list = (problem?: string) => {
    setOwn(loadActions());
    setShown({ kind: "list", problem });
  };

  const keep = (actions: Action[]) => {
    try {
      storeActions(actions);
      list();
    } catch (err) {
      list(reason(err));
    }
  };

  const importFile = async () => {
    const file = await pickAnyFile(".json,application/json");
    if (!file) return;
    try {
      const added = importActions(await file.text());
      keep([...loadActions(), ...added.map((action) => ({ ...action, id: newId() }))]);
    } catch (err) {
      list(reason(err));
    }
  };

  /** Save some text the user asked for, under a name of their choosing. */
  const saveText = async (name: string, text: string) => {
    const target = await chooseSaveTarget(name, true);
    if (target) await writePdf(new Blob([text], { type: "text/plain" }), name, target);
  };

  const start = async (action: Action, request: RunRequest) => {
    const ran = { ...action, output: request.output };
    // Asked first: a browser lets a page ask for a folder, or for leave to write, only straight after a click.
    let folder: Folder | null = "downloads";
    if (request.on === "files" ? ran.output.to === "folder" : ran.steps.some((s) => MAKES_FILES.includes(s.type))) {
      folder = await chooseFolder();
      if (!folder) return;
    }
    if (request.on === "files" && ran.output.to === "same") for (const file of request.files) await file.allowWriting?.().catch(() => false);

    stop.current = false;
    const state: RunState = { running: true, logs: [] };
    const show = () => setShown({ kind: "run", action, state: { ...state, logs: [...state.logs] } });
    show();

    const put = async (where: Folder, name: string, bytes: Uint8Array) => `${await writeInFolder(where, name, bytes)} in ${folderName(where)}`;
    const beside = async (file: BatchFile, name: string, bytes: Uint8Array) => (file.beside ? await file.beside(name, bytes) : put("downloads", name, bytes));
    const sink: Sink<BatchFile> = {
      async result(file, name, bytes) {
        if (ran.output.to === "folder") return put(folder, name, bytes);
        if (ran.output.to === "beside") return beside(file, name, bytes);
        if (!file.over) return put("downloads", name, bytes);
        await file.over(bytes);
        return `${name}, replaced`;
      },
      extra: (file, name, bytes) => (ran.output.to === "folder" ? put(folder, name, bytes) : beside(file, name, bytes)),
    };
    const host: RunHost = {
      newEngine: workerEngine,
      openReader: (language) => openReader([language]),
      answers: request.answers,
      askPassword: (name) => dialogs.askPassword({ title: "Password necessary", message: `${name} has protection. The program tries this password on all protected files in this run.` }),
      progress: (progress) => {
        state.progress = progress;
        show();
      },
      stopped: () => stop.current,
    };

    try {
      if (request.on === "open") {
        if (!doc) return;
        await run(async () => {
          const toFolder: Sink = { result: (_file, name, bytes) => put(folder, name, bytes), extra: (_file, name, bytes) => put(folder, name, bytes) };
          const { log, info } = await runOnOpen(ran, engine, doc.name, host, toFolder);
          state.logs.push(log);
          if (info) applyInfo(info, { select: info.pages.length === doc.pages.length ? [...selection] : [] });
        }, true);
      } else {
        await runOnFiles(ran, request.files, host, sink, (log) => {
          state.logs.push(log);
          show();
        });
      }
    } finally {
      state.running = false;
      show();
    }
  };

  const element =
    shown?.kind === "list" ? (
      <ActionsDialog
        own={own}
        builtIn={BUILT_IN}
        problem={shown.problem}
        onRun={(action) => setShown({ kind: "run", action, state: null })}
        onNew={() => setShown({ kind: "edit", action: newAction() })}
        onEdit={(action) => setShown({ kind: "edit", action })}
        onDuplicate={(action) => keep([...own, copyAction(action, [...own, ...BUILT_IN].map((a) => a.name))])}
        onDelete={(action) =>
          void dialogs
            .choose({
              title: "Delete action",
              message: `Delete "${action.name}"?`,
              buttons: [
                { id: "delete", label: "Delete", kind: "destructive" },
                { id: "cancel", label: "Cancel" },
              ],
            })
            .then((choice) => choice === "delete" && keep(loadActions().filter((a) => a.id !== action.id)))
        }
        onImport={() => void importFile()}
        onExport={(actions) => void saveText(actions.length === 1 ? `${actions[0].name}.json` : "actions.json", exportActions(actions)).catch((err) => list(reason(err)))}
        onClose={() => setShown(null)}
      />
    ) : shown?.kind === "edit" ? (
      <EditorDialog
        key={shown.action.id}
        action={shown.action}
        onSave={(saved) => {
          const actions = loadActions();
          keep(actions.some((a) => a.id === saved.id) ? actions.map((a) => (a.id === saved.id ? saved : a)) : [...actions, saved]);
        }}
        onCancel={() => list()}
      />
    ) : shown?.kind === "run" ? (
      <RunDialog
        key={shown.action.id}
        action={shown.action}
        openName={doc?.name ?? null}
        state={shown.state}
        onStart={(request) => void run(() => start(shown.action, request))}
        onStop={() => (stop.current = true)}
        onSaveLog={(format) =>
          void run(() => saveText(`${shown.action.name} log.${format}`, format === "csv" ? logCsv(shown.state!.logs) : logText(shown.action.name, shown.state!.logs)))
        }
        onClose={() => setShown(null)}
      />
    ) : null;

  return { menu: [{ label: "Actions…", description: "Run a list of steps on one or more documents.", isDisabled: busy, onClick: () => list() }], element };
}
