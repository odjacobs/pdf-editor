import { useEffect, useState } from "react";
import { AltTextDialog, CheckPanel, DocumentDialog, ReadingOrderLayer, TagsPanel } from "../components/accessibility";
import { boxStyle } from "../components/edit/ObjectLayer";
import type { AccessibilityInfo, CheckFix, CheckItem, DocInfo, TagNode, TagPlace } from "../engine/types";
import type { Feature, FeatureArgs } from "./feature";

type Shown = { kind: "alt" } | { kind: "document"; info: AccessibilityInfo; suggestion: string };

/** Accessibility: tags, reading order, alternate text and the accessibility check. */
export function useAccessibility({ engine, dialogs, doc, busy, run, applyInfo, goTo, showPanel }: FeatureArgs): Feature {
  const [shown, setShown] = useState<Shown | null>(null);
  const [reading, setReading] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  const [places, setPlaces] = useState<TagPlace[]>([]);
  const revision = doc?.revision ?? 0;

  // Ids and places hold only until the document changes.
  useEffect(() => setPlaces([]), [revision, doc?.name]);

  const told = (title: string, message: string) => dialogs.choose({ title, message, buttons: [{ id: "ok", label: "OK", kind: "primary" }] });
  const change = (make: () => Promise<DocInfo>, showBusy = false) => run(async () => applyInfo(await make()), showBusy);

  /** Show on the page where an element is. */
  const show = (id: number) =>
    run(async () => {
      const found = await engine.call("tagPlaces", id);
      setPlaces(found);
      if (found.length) goTo(found[0].page, [found[0].box[0], found[0].box[1]]);
    });

  const select = (node: TagNode | null) => {
    setSelected(node?.id ?? null);
    if (node) void show(node.id);
    else setPlaces([]);
  };

  const showItem = (item: CheckItem) => {
    if (item.id !== undefined) {
      setSelected(item.id);
      void show(item.id);
    } else if (item.page !== undefined) goTo(item.page);
  };

  const autotag = () =>
    run(async () => {
      const info = await engine.call("accessibilityInfo");
      if (info.tagged) {
        const answer = await dialogs.choose({
          title: "Replace the tags?",
          message: "This document is tagged already. Tagging it automatically throws the present tags away, with their alternate text.",
          buttons: [
            { id: "replace", label: "Replace the tags", kind: "destructive" },
            { id: "cancel", label: "Cancel" },
          ],
        });
        if (answer !== "replace") return;
      }
      let language: string | undefined;
      if (!info.lang) {
        const given = await dialogs.askText({ title: "Tag the document", message: "What language is the document written in? Screen readers choose their voice by it.", label: "Language", initial: "en-US" });
        if (given === null) return;
        language = given.trim() || undefined;
      }
      let result: Awaited<ReturnType<typeof engine.call<"autotag">>> | null = null;
      const made = await run(async () => {
        result = await engine.call("autotag", { replace: true, language });
        applyInfo(result.info);
      }, true);
      if (!made || !result) return;
      setSelected(null);
      showPanel("tags");
      const { counts, figures } = result as Awaited<ReturnType<typeof engine.call<"autotag">>>;
      const headings = Object.entries(counts).reduce((n, [type, count]) => (/^H\d$/.test(type) ? n + count : n), 0);
      await told(
        "Document tagged",
        `${headings} headings, ${counts.P ?? 0} paragraphs, ${counts.L ?? 0} lists, ${counts.Table ?? 0} tables and ${figures} figures were tagged. ` +
          `The tags are judged from how the pages look, so read them through in the Tags panel.${figures ? " Figures still need alternate text (Set alternate text)." : ""}`,
      );
    });

  const documentDialog = () =>
    run(async () => {
      if (!doc) return;
      const info = await engine.call("accessibilityInfo");
      let suggestion = doc.name.replace(/\.pdf$/i, "");
      // The first heading says more than the file's name does.
      if (!info.title && info.tagged) {
        const all = (nodes: TagNode[]): TagNode[] => nodes.flatMap((n) => [n, ...all(n.children)]);
        const heading = all((await engine.call("tagTree")).nodes).find((n) => /^H1?$/.test(n.standardType) && n.text);
        if (heading) suggestion = heading.text;
      }
      setShown({ kind: "document", info, suggestion });
    });

  const fix = (what: CheckFix) => {
    if (what === "autotag") void autotag();
    else if (what === "title" || what === "language") void documentDialog();
    else if (what === "alt") setShown({ kind: "alt" });
    else if (what === "tabs") void change(() => engine.call("setTabsToStructure"));
    else void change(() => engine.call("setAccessibilityProperties", { marked: true }));
  };

  const remove = async (node: TagNode) => {
    const answer = await dialogs.choose({
      title: `Delete the ${node.type} tag?`,
      message: "The tag and all tags under it are removed. Their content stays on the page, as an artifact that screen readers skip, or with no tag at all.",
      buttons: [
        { id: "artifact", label: "Make it an artifact", kind: "destructive" },
        { id: "untagged", label: "Leave it untagged" },
        { id: "cancel", label: "Cancel" },
      ],
    });
    if (answer !== "artifact" && answer !== "untagged") return;
    if (await change(() => engine.call("deleteTag", node.id, answer))) setSelected(null);
  };

  const toggleReading = () =>
    run(async () => {
      if (!reading && !(await engine.call("accessibilityInfo")).tagged) {
        const answer = await dialogs.choose({
          title: "No tags yet",
          message: "Reading order comes from the tags, and this document has none. Tag it automatically first.",
          buttons: [
            { id: "tag", label: "Tag the document", kind: "primary" },
            { id: "cancel", label: "Cancel" },
          ],
        });
        if (answer !== "tag") return;
        await autotag();
      }
      setSelected(null);
      setPlaces([]);
      setReading(!reading);
    });

  const open = !!doc;
  return {
    menu: [
      { label: "Accessibility check…", isDisabled: !open, onClick: () => showPanel("accessibility") },
      { label: "Tag the document automatically", isDisabled: !open || busy, onClick: () => void autotag() },
      { label: "Set alternate text…", isDisabled: !open || busy, onClick: () => setShown({ kind: "alt" }) },
      { label: "Reading order", ticked: reading, isDisabled: !open, onClick: () => void toggleReading() },
    ],
    element: doc && shown && (
      <>
        {shown.kind === "alt" && (
          <AltTextDialog
            engine={engine}
            revision={revision}
            busy={busy}
            onSave={(id, alt) => change(() => engine.call("setTagProperties", id, { alt }))}
            onDecoration={(id) => change(() => engine.call("deleteTag", id, "artifact"))}
            onClose={() => setShown(null)}
          />
        )}
        {shown.kind === "document" && (
          <DocumentDialog
            info={shown.info}
            suggestion={shown.suggestion}
            onApply={(changes) => {
              setShown(null);
              void change(() => engine.call("setAccessibilityProperties", changes));
            }}
            onClose={() => setShown(null)}
          />
        )}
      </>
    ),
    panels: [
      {
        id: "tags",
        label: "Tags",
        render: () =>
          doc && (
            <TagsPanel
              key={doc.name}
              engine={engine}
              revision={revision}
              selected={selected}
              busy={busy}
              onSelect={select}
              onChange={(make) => change(make)}
              onDelete={(node) => void remove(node)}
              onAutotag={() => void autotag()}
              onDocument={() => void documentDialog()}
            />
          ),
      },
      {
        id: "accessibility",
        label: "Accessibility check",
        render: () => doc && <CheckPanel key={doc.name} engine={engine} revision={revision} busy={busy} onFix={fix} onShow={showItem} />,
      },
    ],
    pageLayer: (index, page, { visible }) => {
      const marks = places.filter((p) => p.page === index);
      if (!marks.length && !(reading && visible)) return null;
      return (
        <>
          {marks.length > 0 && (
            <div className="a11y-layer">
              {marks.map((mark) => (
                <div key={mark.box.join()} className="a11y-mark" data-testid="tag-place" style={boxStyle(mark.box, page)} />
              ))}
            </div>
          )}
          {reading && visible && doc && (
            <ReadingOrderLayer
              engine={engine}
              index={index}
              page={page}
              revision={revision}
              selected={selected}
              busy={busy}
              onSelect={setSelected}
              onMove={(id, by) => void change(() => engine.call("moveRegion", index, id, by))}
              onType={(id, type) => void change(() => engine.call("setRegionType", id, type))}
            />
          )}
        </>
      );
    },
  };
}
