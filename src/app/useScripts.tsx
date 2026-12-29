import { useEffect, useMemo, useRef, useState } from "react";
import type { Feature, FeatureArgs } from "./feature";
import { reason } from "./reason";
import { asking } from "./scriptAsk";
import type { FieldScripting } from "../components/scripts/fieldScripting";
import { ConsoleDialog, type ConsoleLine } from "../components/scripts/ConsoleDialog";
import { Notices, type Notice } from "../components/scripts/Notices";
import { ScriptHits } from "../components/scripts/ScriptHits";
import { ScriptsDialog } from "../components/scripts/ScriptsDialog";
import type { DocInfo, DocumentTrigger, ScriptedTrigger, ScriptEffect, ScriptEntry, ScriptPlaces, ScriptRun } from "../engine/types";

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
/** The least time between one timer's script and the next's, in milliseconds. */
const TIMER_SPACING = 100;

/** What the rest of the window tells the scripts about: the document being saved, printed and closed, and bookmarks clicked. */
export interface ScriptTriggers {
  /** Run one of the document's own events. True when its script changed the document. */
  document(trigger: DocumentTrigger): Promise<boolean>;
  bookmark(path: number[]): void;
}

export type ScriptsFeature = Feature & { triggers: ScriptTriggers; fields?: FieldScripting };

/** Document JavaScript: seeing, editing and running a document's scripts. */
export function useScripts({ engine, dialogs, doc, busy, run, applyInfo, current, selection, goTo, openLink }: FeatureArgs): ScriptsFeature {
  const [enabled, setEnabled] = useState(readSetting);
  const [shown, setShown] = useState<"scripts" | "console" | null>(null);
  const [entries, setEntries] = useState<ScriptEntry[] | null>(null);
  const [places, setPlaces] = useState<ScriptPlaces | null>(null);
  const [lines, setLines] = useState<ConsoleLine[]>([]);
  const [code, setCode] = useState("");
  const [notices, setNotices] = useState<Notice[]>([]);
  const serial = useRef(0);
  /** The page whose open script ran last, and the file it was in. */
  const at = useRef<{ data: unknown; page: number; ran: boolean } | null>(null);
  /** The waits of the timers scripts have set, by the timer's number. */
  const timers = useRef(new Map<number, number>());
  const lastFired = useRef(0);
  /** The field with the keyboard, for its focus and blur scripts. */
  const focused = useRef<{ page: number; id: number; triggers: ScriptedTrigger[] } | null>(null);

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
        case "openLink":
          void openLink(effect.uri);
          break;
        case "timer":
          wait(effect.id, effect.delay, effect.repeat);
          break;
        case "clearTimer":
          clearTimeout(timers.current.get(effect.id));
          timers.current.delete(effect.id);
          break;
        case "refused":
          print({ kind: "note", text: `Refused: ${effect.name}${effect.url ? ` (${effect.url})` : ""}. The program did not send or open data.` });
          notify("The program stopped a script operation", `The script asked for ${effect.name}${effect.url ? `: ${effect.url}` : ""}. The program did not send or open data.`);
          break;
        case "error":
          print({ kind: "error", text: `${effect.where}: ${effect.message}` });
          break;
      }
    }
  };
  /** The latest of these, for effects and callbacks that outlive a render. */
  const latest = useRef({ show, applyInfo, selection, enabled, doc });
  latest.current = { show, applyInfo, selection, enabled, doc };

  const take = (result: ScriptRun) => {
    // What a script changes leaves the pages and annotation the user has picked as they were.
    if (result.info) latest.current.applyInfo(result.info, { select: [...latest.current.selection], keepAnnotation: true });
    latest.current.show(result.effects);
  };
  /** For scripts that run by themselves: a question is asked, and a failure goes to the console, leaving the error bar as it is. */
  const quietly = <T extends ScriptRun>(call: () => Promise<T>): Promise<T | null> =>
    asking(engine, dialogs, call).then(
      (result) => (take(result), result),
      (err) => (print({ kind: "error", text: reason(err) }), null),
    );

  /** Run a timer's script after its wait, and again after that for one that repeats. */
  function wait(id: number, delay: number, repeat: boolean) {
    clearTimeout(timers.current.get(id));
    const fire = () => {
      // However many are waiting, their scripts run no closer together than this.
      const early = lastFired.current + TIMER_SPACING - Date.now();
      if (early > 0) return void timers.current.set(id, window.setTimeout(fire, early));
      lastFired.current = Date.now();
      void quietly(() => engine.call("runTimer", id)).then((result) => {
        // One that a script has cleared meanwhile is gone from the list.
        if (!timers.current.has(id)) return;
        if (repeat && result) wait(id, delay, repeat);
        else timers.current.delete(id);
      });
    };
    timers.current.set(id, window.setTimeout(fire, delay));
  }
  const stopTimers = () => {
    for (const waiting of timers.current.values()) clearTimeout(waiting);
    timers.current.clear();
  };
  useEffect(() => stopTimers, []); // eslint-disable-line react-hooks/exhaustive-deps

  const fields = useMemo<FieldScripting>(() => {
    const event: FieldScripting["event"] = async (page, id, trigger) => {
      await quietly(() => engine.call("runWidgetScript", page, id, trigger));
    };
    const blur: FieldScripting["blur"] = (id) => {
      const had = focused.current;
      if (!had || (id !== undefined && had.id !== id)) return Promise.resolve();
      focused.current = null;
      return had.triggers.includes("Bl") ? event(had.page, had.id, "Bl") : Promise.resolve();
    };
    return {
      event,
      blur,
      focus(page, id, triggers) {
        if (focused.current?.page === page && focused.current.id === id) return Promise.resolve();
        // Both are queued at once, ahead of whatever the click goes on to do.
        const left = blur();
        focused.current = { page, id, triggers };
        const taken = triggers.includes("Fo") ? event(page, id, "Fo") : Promise.resolve();
        return Promise.all([left, taken]).then(() => undefined);
      },
      async keystroke(page, id, change) {
        const result = await quietly(() => engine.call("fieldKeystroke", page, id, change));
        return result;
      },
    };
  }, [engine]); // eslint-disable-line react-hooks/exhaustive-deps

  const triggers: ScriptTriggers = {
    async document(trigger) {
      if (!latest.current.doc || !latest.current.enabled) return false;
      return !!(await quietly(() => engine.call("runDocumentScripts", trigger)))?.info;
    },
    bookmark(path) {
      if (latest.current.enabled) void quietly(() => engine.call("runBookmarkScript", path));
    },
  };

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
  useEffect(() => {
    if (!enabled) stopTimers();
  }, [enabled]); // eslint-disable-line react-hooks/exhaustive-deps

  // A document just opened: its open scripts run, then those of the page on show.
  const data = doc?.data;
  const fresh = doc?.revision === 0;
  useEffect(() => {
    if (!data) return;
    // New data with no edits behind it is another document; otherwise it is this one, written out afresh.
    if (!at.current || (fresh && at.current.data !== data)) {
      at.current = { data, page: current, ran: false };
      // What the last document's scripts left waiting is dropped with it.
      stopTimers();
      focused.current = null;
    }
    at.current.data = data;
    // Turned on later, a document's open scripts run then.
    if (!enabled || at.current.ran) return;
    at.current.ran = true;
    at.current.page = current;
    void quietly(() => engine.call("runOpenScripts"));
    void quietly(() => engine.call("runPageScripts", null, current));
  }, [engine, data, enabled]);

  // Told when the document has scripts that are not being run.
  useEffect(() => {
    if (!data || enabled) return;
    let stale = false;
    engine
      .call("scriptStatus")
      .then(({ count }) => {
        if (!stale && count) notify("Scripts are turned off", "This document has scripts. The program does not run them.", { label: "Run document scripts", run: () => turnOn(true) });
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
    void quietly(() => engine.call("runPageScripts", left, current));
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
    Promise.all([engine.call("scriptInventory"), engine.call("scriptPlaces")])
      .then(([found, where]) => {
        if (stale) return;
        setEntries(found);
        setPlaces(where);
      })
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
    void quietly(() => engine.call("runConsole", typed));
  };

  const removeAll = async () => {
    const choice = await dialogs.choose({
      title: "Remove all scripts?",
      message: "This removes all scripts from the document. These include the document-level scripts and the scripts of pages, fields, bookmarks and links.",
      buttons: [
        { id: "remove", label: "Remove all", kind: "destructive" },
        { id: "cancel", label: "Cancel" },
      ],
    });
    if (choice === "remove") await change(() => engine.call("removeAllScripts"));
  };

  return {
    triggers,
    fields: doc && enabled ? fields : undefined,
    settings: [{ group: "Document scripts", label: "Run document scripts", description: "Scripts in a document can calculate fields and check values.", value: enabled, onChange: turnOn }],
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
            places={places}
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
            <ScriptHits engine={engine} index={index} page={page} revision={doc.revision} visible={visible} scripting={fields} onClick={(id) => void quietly(() => engine.call("runClickScript", index, id))} />
          )
        : undefined,
  };
}
