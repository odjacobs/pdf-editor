import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { DocumentTrigger, FieldTrigger, ScriptPlaces, ScriptTarget, WidgetTrigger } from "../../engine/types";

const DOCUMENT: [DocumentTrigger | "open", string][] = [
  ["open", "When opened"], ["WC", "Before close"], ["WS", "Before save"], ["DS", "After save"], ["WP", "Before print"], ["DP", "After print"],
];
const PAGE: ["O" | "C", string][] = [["O", "Page opened"], ["C", "Page closed"]];
const FIELD: [FieldTrigger, string][] = [["K", "Keystroke"], ["F", "Format"], ["V", "Validate"], ["C", "Calculate"]];
const WIDGET: [WidgetTrigger, string][] = [
  ["U", "Mouse up"], ["D", "Mouse down"], ["E", "Mouse enter"], ["X", "Mouse exit"], ["Fo", "Focus"], ["Bl", "Blur"], ["A", "Click"],
  ["PO", "Page opened"], ["PC", "Page closed"], ["PV", "Page shown"], ["PI", "Page hidden"],
];

type Kind = "library" | "document" | "page" | "field" | "widget" | "bookmark" | "link";
const KINDS: [Kind, string][] = [
  ["library", "A document-level script"],
  ["document", "The document"],
  ["page", "A page"],
  ["field", "A form field"],
  ["widget", "A field location on a page"],
  ["bookmark", "A bookmark"],
  ["link", "A link"],
];

const options = (list: [string, string][]) => list.map(([value, label]) => ({ value, label }));

interface Props {
  /** Null while the document is being read. */
  places: ScriptPlaces | null;
  /** The page being looked at, counted from 0. */
  current: number;
  onLibrary: (name: string) => Promise<void>;
  onPlace: (target: ScriptTarget) => Promise<void>;
}

/** Choose where a new script goes and what is to set it off. */
export function AddScript({ places, current, onLibrary, onPlace }: Props) {
  const [kind, setKind] = useState<Kind>("library");
  const [name, setName] = useState("");
  const [trigger, setTrigger] = useState("");
  const [item, setItem] = useState("");
  const [page, setPage] = useState(String(current + 1));

  const items: { value: string; label: string }[] = !places
    ? []
    : kind === "field"
      ? places.fields.map((f) => ({ value: f, label: f }))
      : kind === "widget"
        ? places.widgets.map((w) => ({ value: `${w.page}:${w.id}`, label: w.label }))
        : kind === "bookmark"
          ? places.bookmarks.map((b) => ({ value: b.path.join("."), label: b.label }))
          : kind === "link"
            ? places.links.map((l) => ({ value: `${l.page}:${l.id}`, label: l.label }))
            : [];
  const needsItem = kind === "field" || kind === "widget" || kind === "bookmark" || kind === "link";
  const chosen = items.some((i) => i.value === item) ? item : (items[0]?.value ?? "");
  const triggers: [string, string][] =
    kind === "document" ? DOCUMENT : kind === "page" ? PAGE : kind === "field" ? FIELD : kind === "widget" ? WIDGET : kind === "link" ? [["A", "Click"], ...WIDGET.slice(0, 6)] : [];
  const event = triggers.some(([v]) => v === trigger) ? trigger : (triggers[0]?.[0] ?? "");
  const pageNumber = Number(page);
  const pageThere = Number.isInteger(pageNumber) && pageNumber >= 1 && pageNumber <= (places?.pages ?? 0);
  const ready = !!places && (kind === "library" ? !!name.trim() : needsItem ? !!chosen : kind !== "page" || pageThere);

  const target = (): ScriptTarget => {
    const [first, second] = chosen.split(":").map(Number);
    switch (kind) {
      case "document":
        return event === "open" ? { kind: "open" } : { kind: "docAction", trigger: event as DocumentTrigger };
      case "page":
        return { kind: "pageAction", page: pageNumber - 1, trigger: event as "O" | "C" };
      case "field":
        return { kind: "field", name: chosen, trigger: event as FieldTrigger };
      case "widget":
        return { kind: "widget", page: first, id: second, trigger: event as WidgetTrigger };
      case "bookmark":
        return { kind: "bookmark", path: chosen.split(".").map(Number) };
      default:
        return { kind: "annot", page: first, id: second, trigger: event as "A" | WidgetTrigger };
    }
  };

  return (
    <div className="scripts-add">
      <Selector label="Add a script" options={options(KINDS)} value={kind} onChange={(v) => v && setKind(v as Kind)} />
      {kind === "library" && <TextInput label="Name" value={name} onChange={setName} />}
      {kind === "page" && <TextInput label="Page" value={page} onChange={setPage} />}
      {needsItem &&
        (items.length ? (
          <Selector label="Which one" options={items} value={chosen} onChange={(v) => v && setItem(v)} />
        ) : (
          <p>The document has none.</p>
        ))}
      {triggers.length > 0 && <Selector label="When" options={options(triggers)} value={event} onChange={(v) => v && setTrigger(v)} />}
      <Button
        label="Add"
        isDisabled={!ready}
        onClick={() => void (kind === "library" ? onLibrary(name.trim()).then(() => setName("")) : onPlace(target()))}
      />
    </div>
  );
}
