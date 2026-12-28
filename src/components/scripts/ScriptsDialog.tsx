import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { ScriptEntry, ScriptTarget } from "../../engine/types";
import { CodeEditor } from "./CodeEditor";
import "./scripts.css";

export interface ScriptsDialogProps {
  /** Null while the document is being read. */
  entries: ScriptEntry[] | null;
  /** The page being looked at, counted from 0: where a page script would be added. */
  current: number;
  onSave: (target: ScriptTarget, script: string) => Promise<boolean>;
  onRemove: (target: ScriptTarget) => Promise<boolean>;
  onAdd: (name: string, script: string) => Promise<boolean>;
  onRename: (name: string, newName: string) => Promise<boolean>;
  onRemoveAll: () => void;
  onClose: () => void;
}

const GROUPS: [ScriptEntry["group"], string][] = [
  ["document", "Document-level scripts"],
  ["actions", "Document actions"],
  ["pages", "Pages"],
  ["fields", "Form fields"],
  ["bookmarks", "Bookmarks"],
  ["links", "Links and annotations"],
];

const keyOf = (target: ScriptTarget) => JSON.stringify(target);

/** The scripts that can be added where there is none yet. */
const NEW: { value: string; label: string; target?: (page: number) => ScriptTarget }[] = [
  { value: "document", label: "A document-level script" },
  { value: "open", label: "When the document is opened", target: () => ({ kind: "open" }) },
  { value: "WC", label: "Before the document is closed", target: () => ({ kind: "docAction", trigger: "WC" }) },
  { value: "WS", label: "Before the document is saved", target: () => ({ kind: "docAction", trigger: "WS" }) },
  { value: "DS", label: "After the document is saved", target: () => ({ kind: "docAction", trigger: "DS" }) },
  { value: "WP", label: "Before the document is printed", target: () => ({ kind: "docAction", trigger: "WP" }) },
  { value: "DP", label: "After the document is printed", target: () => ({ kind: "docAction", trigger: "DP" }) },
  { value: "O", label: "When this page is opened", target: (page) => ({ kind: "pageAction", page, trigger: "O" }) },
  { value: "C", label: "When this page is left", target: (page) => ({ kind: "pageAction", page, trigger: "C" }) },
];

/** The scripts the document carries, by where they are, with an editor for each. */
export function ScriptsDialog({ entries, current, onSave, onRemove, onAdd, onRename, onRemoveAll, onClose }: ScriptsDialogProps) {
  const [selected, setSelected] = useState<string | null>(null);
  /** Edited text not yet saved, by place. */
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [adding, setAdding] = useState("document");
  const [newName, setNewName] = useState("");
  const [rename, setRename] = useState<{ of: string; to: string } | null>(null);

  const entry = entries?.find((e) => keyOf(e.target) === selected) ?? entries?.[0];
  const key = entry && keyOf(entry.target);
  const draft = entry && key ? (drafts[key] ?? entry.script) : "";
  const forget = (k: string) => setDrafts(({ [k]: _, ...rest }) => rest);

  const add = async () => {
    const choice = NEW.find((n) => n.value === adding)!;
    if (!choice.target) {
      const name = newName.trim();
      if (name && (await onAdd(name, ""))) {
        setSelected(keyOf({ kind: "document", name }));
        setNewName("");
      }
      return;
    }
    const target = choice.target(current);
    const found = entries?.find((e) => keyOf({ ...e.target, part: undefined } as ScriptTarget) === keyOf(target));
    if (found) setSelected(keyOf(found.target));
    else if (await onSave(target, "")) setSelected(keyOf({ ...target, part: 0 } as ScriptTarget));
  };

  return (
    <Dialog isOpen purpose="form" width={880} onOpenChange={(open) => !open && onClose()}>
      <div className="modal-body">
        <DialogHeader title="Document scripts" />
        <div className="scripts-columns">
          <nav className="scripts-tree" aria-label="Scripts in this document">
            {entries === null && <p>Reading the document…</p>}
            {entries?.length === 0 && <p>This document has no scripts.</p>}
            {GROUPS.map(([group, title]) => {
              const inside = entries?.filter((e) => e.group === group) ?? [];
              if (!inside.length) return null;
              return (
                <section key={group}>
                  <h3>{title}</h3>
                  <ul>
                    {inside.map((e) => {
                      const k = keyOf(e.target);
                      const label = group === "document" ? e.name : `${e.where}: ${e.name}`;
                      return (
                        <li key={k}>
                          <button type="button" aria-current={k === key} onClick={() => setSelected(k)}>
                            {label}
                            {drafts[k] !== undefined && " (not saved)"}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              );
            })}
          </nav>
          <div className="scripts-editor">
            {entry && key ? (
              <>
                <h3>
                  {entry.where}: {entry.name}
                </h3>
                <CodeEditor label="Script" value={draft} onChange={(text) => setDrafts((d) => ({ ...d, [key]: text }))} />
                <div className="modal-buttons">
                  {entry.target.kind === "document" &&
                    (rename?.of === key ? (
                      <form
                        className="scripts-rename push-right"
                        onSubmit={async (e) => {
                          e.preventDefault();
                          if (entry.target.kind !== "document") return;
                          const to = rename.to.trim();
                          if (await onRename(entry.target.name, to)) {
                            forget(key);
                            setSelected(keyOf({ kind: "document", name: to }));
                            setRename(null);
                          }
                        }}
                      >
                        <TextInput label="New name" isLabelHidden value={rename.to} onChange={(to) => setRename({ of: key, to })} />
                        <Button type="submit" label="Rename" />
                      </form>
                    ) : (
                      <span className="push-right">
                        <Button label="Rename…" onClick={() => setRename({ of: key, to: entry.name })} />
                      </span>
                    ))}
                  <Button label="Remove" variant="destructive" onClick={() => void onRemove(entry.target).then((ok) => ok && forget(key))} />
                  <Button label="Save script" variant="primary" isDisabled={draft === entry.script} onClick={() => void onSave(entry.target, draft).then((ok) => ok && forget(key))} />
                </div>
              </>
            ) : (
              <p>Add a script below.</p>
            )}
          </div>
        </div>
        <div className="scripts-add">
          <Selector label="Add a script" options={NEW.map(({ value, label }) => ({ value, label }))} value={adding} onChange={(v) => v && setAdding(v)} />
          {adding === "document" && <TextInput label="Name" value={newName} onChange={setNewName} />}
          <Button label="Add" isDisabled={entries === null || (adding === "document" && !newName.trim())} onClick={() => void add()} />
        </div>
        <div className="modal-buttons">
          <span className="push-right">
            <Button label="Remove all scripts" variant="destructive" isDisabled={!entries?.length} onClick={onRemoveAll} />
          </span>
          <Button label="Close" onClick={onClose} />
        </div>
      </div>
    </Dialog>
  );
}
