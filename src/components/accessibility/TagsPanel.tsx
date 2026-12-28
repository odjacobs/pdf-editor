import { useEffect, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import type { EngineClient } from "../../engine/client";
import type { DocInfo, TagNode, TagProperties } from "../../engine/types";
import { useLoaded } from "../panels/useLoaded";
import "./accessibility.css";

export interface TagsPanelProps {
  engine: EngineClient;
  /** The tree is read again when this changes. */
  revision: number;
  selected: number | null;
  busy: boolean;
  onSelect: (node: TagNode | null) => void;
  /** Make a change to the document; resolves to whether it was made. */
  onChange: (change: () => Promise<DocInfo>) => Promise<boolean>;
  onDelete: (node: TagNode) => void;
  onAutotag: () => void;
  onDocument: () => void;
}

interface Place {
  node: TagNode;
  /** The id of the element it is under; 0 at the top. */
  parent: number;
  index: number;
  siblings: TagNode[];
}

function placesOf(nodes: TagNode[]): Map<number, Place> {
  const found = new Map<number, Place>();
  const add = (list: TagNode[], parent: number) =>
    list.forEach((node, index) => {
      found.set(node.id, { node, parent, index, siblings: list });
      add(node.children, node.id);
    });
  add(nodes, 0);
  return found;
}

/** The structure tree: open and close it, choose an element to see it on the page, change it, move it or delete it. */
export function TagsPanel({ engine, revision, selected, busy, onSelect, onChange, onDelete, onAutotag, onDocument }: TagsPanelProps) {
  const { data, error } = useLoaded(engine, (e) => e.call("tagTree"), revision);
  /** Elements closed; the rest are open. */
  const [closed, setClosed] = useState<ReadonlySet<number>>(new Set());
  const places = placesOf(data?.nodes ?? []);
  const place = selected === null ? undefined : places.get(selected);

  const move = (parent: number, index: number) => place && void onChange(() => engine.call("moveTag", place.node.id, parent, index));
  const above = place && places.get(place.parent);
  const before = place && place.siblings[place.index - 1];

  const rows = (nodes: TagNode[], depth: number) => (
    <ul role={depth ? "group" : "tree"} aria-label={depth ? undefined : "Tags"} className={depth ? undefined : "a11y-tree"}>
      {nodes.map((node) => {
        const open = !closed.has(node.id);
        const about = node.title ?? node.alt ?? node.text;
        return (
          <li key={node.id} role="treeitem" aria-selected={node.id === selected} aria-expanded={node.children.length ? open : undefined} aria-label={`${node.type} ${about}`.trim()}>
            <div className={node.id === selected ? "a11y-row selected" : "a11y-row"} style={{ paddingLeft: depth * 12 }}>
              {node.children.length ? (
                <button
                  className="a11y-twisty"
                  aria-label={open ? `Collapse ${node.type}` : `Expand ${node.type}`}
                  onClick={() => setClosed((c) => new Set(open ? [...c, node.id] : [...c].filter((id) => id !== node.id)))}
                >
                  {open ? "▾" : "▸"}
                </button>
              ) : (
                <span className="a11y-twisty" />
              )}
              <button className="a11y-name" onClick={() => onSelect(node)}>
                <b>{node.type}</b>
                <span>{about}</span>
              </button>
            </div>
            {open && node.children.length > 0 && rows(node.children, depth + 1)}
          </li>
        );
      })}
    </ul>
  );

  return (
    <div className="a11y-panel">
      <div className="panel-tools">
        <Button size="sm" variant="ghost" label="Document…" isDisabled={busy} onClick={onDocument} />
      </div>
      {error ? (
        <p className="panel-note panel-error">{error}</p>
      ) : !data ? (
        <p className="panel-note">The program reads the tags…</p>
      ) : !data.nodes.length ? (
        <div className="panel-note">
          <p>This document has no tags.</p>
          <Button size="sm" label="Tag the document automatically" isDisabled={busy} onClick={onAutotag} />
        </div>
      ) : (
        <div className="a11y-scroll">
          {rows(data.nodes, 0)}
          {data.truncated && <p className="panel-note">There are too many tags. The list shows only the first tags.</p>}
        </div>
      )}
      {place && (
        <TagEditor
          key={`${place.node.id} ${revision}`}
          node={place.node}
          busy={busy}
          onSave={(properties) => void onChange(() => engine.call("setTagProperties", place.node.id, properties))}
        >
          <Button size="sm" label="Move up" isDisabled={busy || place.index === 0} onClick={() => move(place.parent, place.index - 1)} />
          <Button size="sm" label="Move down" isDisabled={busy || place.index >= place.siblings.length - 1} onClick={() => move(place.parent, place.index + 1)} />
          <Button size="sm" label="Move out" isDisabled={busy || !above} onClick={() => above && move(above.parent, above.index + 1)} />
          <Button size="sm" label="Move in" isDisabled={busy || !before} onClick={() => before && move(before.id, before.children.length)} />
          <Button size="sm" variant="destructive" label="Delete tag…" isDisabled={busy} onClick={() => onDelete(place.node)} />
        </TagEditor>
      )}
    </div>
  );
}

const FIELDS = [
  ["type", "Type"],
  ["title", "Title"],
  ["alt", "Alternate text"],
  ["actualText", "Actual text"],
  ["lang", "Language"],
] as const;

/** The types offered while typing; any other may be written. */
const TYPES = ["Document", "Part", "Sect", "Div", "H1", "H2", "H3", "H4", "H5", "H6", "P", "L", "LI", "Lbl", "LBody", "Table", "TR", "TH", "TD", "Figure", "Formula", "Caption", "Link", "Form", "Annot", "Span", "Note", "BlockQuote", "TOC", "TOCI"];

function TagEditor({ node, busy, onSave, children }: { node: TagNode; busy: boolean; onSave: (p: TagProperties) => void; children: React.ReactNode }) {
  const original = () => Object.fromEntries(FIELDS.map(([key]) => [key, node[key] ?? ""])) as Required<TagProperties>;
  const [values, setValues] = useState(original);
  useEffect(() => setValues(original()), [node]); // eslint-disable-line react-hooks/exhaustive-deps
  const changed = FIELDS.filter(([key]) => values[key] !== (node[key] ?? ""));
  return (
    <form
      className="a11y-edit"
      aria-label="Tag properties"
      onSubmit={(e) => {
        e.preventDefault();
        if (changed.length) onSave(Object.fromEntries(changed.map(([key]) => [key, values[key]])));
      }}
    >
      {FIELDS.map(([key, label]) => (
        <label key={key}>
          {label}
          <input value={values[key]} list={key === "type" ? "a11y-types" : undefined} onChange={(e) => setValues((v) => ({ ...v, [key]: e.target.value }))} />
        </label>
      ))}
      <datalist id="a11y-types">
        {TYPES.map((type) => (
          <option key={type} value={type} />
        ))}
      </datalist>
      <div className="a11y-buttons">
        <Button size="sm" type="submit" variant="primary" label="Save tag" isDisabled={busy || !changed.length || !values.type.trim()} />
        {children}
      </div>
    </form>
  );
}
