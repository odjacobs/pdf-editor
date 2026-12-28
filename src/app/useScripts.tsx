import { useEffect, useRef, useState } from "react";
import type { Feature, FeatureArgs } from "./feature";
import { reason } from "./reason";
import { ConsoleDialog, type ConsoleLine } from "../components/scripts/ConsoleDialog";
import { Notices, type Notice } from "../components/scripts/Notices";
import { ScriptHits } from "../components/scripts/ScriptHits";
import { ScriptsDialog } from "../components/scripts/ScriptsDialog";
import type { DocInfo, ScriptEffect, ScriptEntry, ScriptRun } from "../engine/types";

const SETTING = "pdf-editor.run-scripts";
const readSetting = () => {
  try {
    return localStorage.getItem(SETTING) !== "off";
  } catch {
    return true;
  }
};
const MAX_LINES = 500;
const MAX_NOTICES = 6;

/** Document JavaScript: seeing, editing and running a document's scripts. */
export function useScripts({ engine, dialogs, doc, busy, run, applyInfo, current, goTo }: FeatureArgs): Feature {
  const [enabled, setEnabled] = useState(readSetting);
  const [shown, setShown] = useState<"scripts" | "console" | null>(null);
  const [entries, setEntries] = useState<ScriptEntry[] | null>(null);
  const [lines, setLines] = useState<ConsoleLine[]>([]);
  const [code, setCode] = useState("");
  const [notices, setNotices] = useState<Notice[]>([]);
  const serial = useRef(0);
  /** The page whose open script ran last, and the file it was in. */
  const at = useRef<{ data: unknown; page: number; ran: boolean } | null>(null);

  const print = (...added: ConsoleLine[]) => setLines((all) => [...all, ...added].slice(-MAX_LINES));
  const notify = (title: string, message: string, action?: Notice["action"]) =>
    setNotices((all) => [...all, { id: ++serial.current, title, message, action }].slice(-MAX_NOTICES));

  const show = (effects: ScriptEffect[]) => {
    for (const effect of effects) {
      switch (effect.kind) {
        case "alert":
          notify(effect.title || "A script in this document says", effect.message);
          // The console dialog covers the corner the notice is in.
          print({ kind: "note", text: `Alert: ${effect.message}` });
          break;
        case "console":
          print({ kind: "output", text: effect.text });
          break;
        case "consoleClear":
          setLines([]);
          break;
        case "goTo":
          goTo(effect.page);
          break;
        case "refused":
          print({ kind: "note", text: `Refused: ${effect.name}${effect.url ? ` (${effect.url})` : ""}. Nothing was sent or opened.` });
          notify("A script was stopped from doing something", `It asked for ${effect.name}${effect.url ? `: ${effect.url}` : ""}. Nothing was sent or opened.`);
          break;
        case "error":
          print({ kind: "error", text: `${effect.where}: ${effect.message}` });
          break;
      }
    }
  };
  /** The latest of these, for effects and callbacks that outlive a render. */
  const latest = useRef({ show, applyInfo });
  latest.current = { show, applyInfo };

  const take = (result: ScriptRun) => {
    if (result.info) latest.current.applyInfo(result.info);
    latest.current.show(result.effects);
  };
  /** For scripts that run by themselves: a failure goes to the console, leaving the error bar as it is. */
  const quietly = (work: Promise<ScriptRun>) => work.then(take).catch((err) => print({ kind: "error", text: reason(err) }));

  const turnOn = (on: boolean) => {
    setEnabled(on);
    try {
      localStorage.setItem(SETTING, on ? "on" : "off");
    } catch {
      // The choice then lasts as long as the window.
    }
  };

  const name = doc?.name;
  useEffect(() => {
    void engine.call("setScriptSettings", { enabled, fileName: name ?? "", page: current });
  }, [engine, enabled, name, current]);

  // A document just opened: its open scripts run, then those of the page on show.
  const data = doc?.data;
  const fresh = doc?.revision === 0;
  useEffect(() => {
    if (!data) return;
    // New data with no edits behind it is another document; otherwise it is this one, written out afresh.
    if (!at.current || (fresh && at.current.data !== data)) {
      at.current = { data, page: current, ran: false };
    }
    at.current.data = data;
    // Turned on later, a document's open scripts run then.
    if (!enabled || at.current.ran) return;
    at.current.ran = true;
    at.current.page = current;
    void quietly(engine.call("runOpenScripts")).then(() => quietly(engine.call("runPageScripts", null, current)));
  }, [engine, data, enabled]);

  // Told when the document has scripts that are not being run.
  useEffect(() => {
    if (!data || enabled) return;
    let stale = false;
    engine
      .call("scriptStatus")
      .then(({ count }) => {
        if (!stale && count) notify("Scripts are turned off", "This document has scripts that are not being run.", { label: "Run document scripts", run: () => turnOn(true) });
      })
      .catch((err) => console.error("Counting the scripts failed", err));
    return () => {
      stale = true;
      setNotices((all) => all.filter((n) => !n.action));
    };
  }, [engine, data, enabled]);

  useEffect(() => {
    const now = at.current;
    if (!enabled || !now || now.page === current) return;
    const left = now.page;
    now.page = current;
    void quietly(engine.call("runPageScripts", left, current));
  }, [engine, current, enabled]);

  // What field scripts had to say during an edit.
  const revision = doc?.revision;
  useEffect(() => {
    if (!revision) return;
    engine
      .call("takeScriptEffects")
      .then((effects) => latest.current.show(effects))
      .catch((err) => console.error("Reading what the scripts said failed", err));
  }, [engine, revision]);

  // The list shown in the dialog, read again after every change.
  useEffect(() => {
    if (shown !== "scripts" || !data) return;
    let stale = false;
    engine
      .call("scriptInventory")
      .then((found) => !stale && setEntries(found))
      .catch((err) => {
        if (stale) return;
        setShown(null);
        void run(async () => Promise.reject(err));
      });
    return () => {
      stale = true;
    };
  }, [engine, shown, data, revision]);

  const change = (make: () => Promise<DocInfo>) => run(async () => applyInfo(await make()));

  const runCode = () => {
    const typed = code;
    if (!typed.trim() || !enabled) return;
    print({ kind: "input", text: "> " + typed });
    void quietly(engine.call("runConsole", typed));
  };

  const removeAll = async () => {
    const choice = await dialogs.choose({
      title: "Remove all scripts?",
      message: "Every script in the document is taken out: document-level scripts, and those of its pages, fields, bookmarks and links.",
      buttons: [
        { id: "remove", label: "Remove all", kind: "destructive" },
        { id: "cancel", label: "Cancel" },
      ],
    });
    if (choice === "remove") await change(() => engine.call("removeAllScripts"));
  };

  return {
    menu: [
      {
        label: "Document scripts…",
        isDisabled: !doc || busy,
        onClick: () => {
          setEntries(null);
          setShown("scripts");
        },
      },
      { label: "JavaScript console…", isDisabled: !doc || busy, onClick: () => setShown("console") },
      { label: "Run document scripts", ticked: enabled, onClick: () => turnOn(!enabled) },
    ],
    element: (
      <>
        {shown === "scripts" && doc && (
          <ScriptsDialog
            entries={entries}
            current={current}
            onSave={(target, script) => change(() => engine.call("setScript", target, script))}
            onRemove={(target) => change(() => engine.call("setScript", target, null))}
            onAdd={(title, script) => change(() => engine.call("addDocumentScript", title, script))}
            onRename={(from, to) => change(() => engine.call("renameDocumentScript", from, to))}
            onRemoveAll={() => void removeAll()}
            onClose={() => setShown(null)}
          />
        )}
        {shown === "console" && doc && (
          <ConsoleDialog lines={lines} code={code} onCode={setCode} onRun={runCode} onClear={() => setLines([])} enabled={enabled} onClose={() => setShown(null)} />
        )}
        <Notices notices={notices} onDismiss={(id) => setNotices((all) => all.filter((n) => n.id !== id))} />
      </>
    ),
    pageLayer:
      doc && enabled
        ? (index, page, { visible }) => (
            <ScriptHits engine={engine} index={index} page={page} revision={doc.revision} visible={visible} onClick={(id) => void quietly(engine.call("runClickScript", index, id))} />
          )
        : undefined,
  };
}
