import { useEffect, useRef, useState } from "react";
import { EngineClient } from "./engine/client";
import { guardWindowClose } from "./platform/desktop";
import type { OpenedFile } from "./platform/files";
import { Workspace, type Shell, type WorkspaceHandle } from "./Workspace";
import { shortcut } from "./platform/keys";

/** One open document's tab: its own engines, so that one document's work never waits on another's. */
interface Tab {
  id: number;
  engine: EngineClient;
  /** A file to open as the tab appears. */
  initial?: OpenedFile;
  name: string | null;
  unsaved: boolean;
}

let nextTab = 1;
const newTab = (initial?: OpenedFile): Tab => ({ id: nextTab++, engine: new EngineClient(), initial, name: initial?.name ?? null, unsaved: false });

/** In development: ?open=/dev/sample.pdf opens a file served by the dev server in the first tab. */
const startUrl = import.meta.env.DEV ? new URLSearchParams(location.search).get("open") : null;

/** The window: a tab for each open document, and the one in front. */
export function App() {
  const [tabs, setTabs] = useState<Tab[]>(() => [newTab()]);
  const [front, setFront] = useState(() => tabs[0].id);
  const first = useRef(tabs[0].id);
  const handles = useRef(new Map<number, WorkspaceHandle>());
  const latest = useRef({ tabs, front });
  latest.current = { tabs, front };

  /** Close a tab once its document is saved or given up. False if the user wants to keep it. */
  const close = async (id: number): Promise<boolean> => {
    // Its questions are asked in its own tab.
    setFront(id);
    const handle = handles.current.get(id);
    if (handle && !(await handle.confirmDiscard())) return false;
    const { tabs: now } = latest.current;
    const at = now.findIndex((t) => t.id === id);
    if (at < 0) return true;
    now[at].engine.dispose();
    handles.current.delete(id);
    const rest = now.filter((t) => t.id !== id);
    // The window always has a tab, if only an empty one.
    const next = rest.length ? rest : [newTab()];
    setTabs(next);
    setFront(next[Math.min(at, next.length - 1)].id);
    return true;
  };

  const shellFor = (id: number): Shell => ({
    openFile(file) {
      const handle = handles.current.get(id);
      if (handle && !handle.hasDocument()) return void handle.load(file);
      const tab = newTab(file);
      setTabs((all) => [...all, tab]);
      setFront(tab.id);
    },
    closeTab: () => void close(id),
    stepTab(by) {
      const { tabs: now, front: at } = latest.current;
      const i = now.findIndex((t) => t.id === at);
      setFront(now[(i + by + now.length) % now.length].id);
    },
    report: ({ name, unsaved }) =>
      setTabs((all) => (all.some((t) => t.id === id && (t.name !== name || t.unsaved !== unsaved)) ? all.map((t) => (t.id === id ? { ...t, name, unsaved } : t)) : all)),
  });
  // One shell per tab, kept, so that a workspace is not given a new one on every render.
  const shells = useRef(new Map<number, Shell>());
  const shell = (id: number) => shells.current.get(id) ?? (shells.current.set(id, shellFor(id)), shells.current.get(id)!);

  // The desktop window closes only once every tab with unsaved changes has been asked about.
  useEffect(
    () =>
      guardWindowClose(async () => {
        // Every open document is closing: each runs its own script for that and is asked about if it has changes.
        // The newest first: saving a member of a portfolio changes the portfolio, which was opened before it.
        for (const { id } of [...latest.current.tabs].filter((t) => t.name !== null).reverse()) {
          setFront(id);
          if (!(await handles.current.get(id)?.confirmDiscard())) return false;
          // Time for what that save changed in another tab to be reported.
          await new Promise((next) => setTimeout(next, 100));
        }
        return true;
      }),
    [],
  );

  const named = tabs.filter((t) => t.name !== null);
  return (
    <div className="frame">
      {(tabs.length > 1 || named.length > 0) && (
        <div className="tabs" role="tablist" aria-label="Open documents">
          {tabs.map((tab) => (
            <div key={tab.id} className={tab.id === front ? "tab front" : "tab"}>
              <button type="button" role="tab" aria-selected={tab.id === front} className="tab-name" title={tab.name ?? undefined} onClick={() => setFront(tab.id)}>
                {tab.unsaved && <span className="tab-unsaved" aria-label="Unsaved changes">•</span>}
                <span>{tab.name ?? "New tab"}</span>
              </button>
              <button type="button" className="tab-close" aria-label={`Close ${tab.name ?? "tab"}`} title={`Close (${shortcut("Ctrl+W")})`} onClick={() => void close(tab.id)}>
                ×
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="stage">
        {tabs.map((tab) => (
          <Workspace
            key={tab.id}
            ref={(handle) => {
              if (handle) handles.current.set(tab.id, handle);
            }}
            engine={tab.engine}
            active={tab.id === front}
            shell={shell(tab.id)}
            initial={tab.initial}
            startUrl={tab.id === first.current ? startUrl : null}
          />
        ))}
      </div>
    </div>
  );
}
