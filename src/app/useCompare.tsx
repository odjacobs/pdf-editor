import { useEffect, useRef, useState } from "react";
import type { Feature, FeatureArgs } from "./feature";
import { withPassword } from "./useDocument";
import { CompareDialog, CompareProgressDialog } from "../components/compare/CompareDialog";
import { ComparePanel, shownBy, type CompareFilter } from "../components/compare/ComparePanel";
import { CompareMarks, isOnPage } from "../components/compare/marks";
import { SideBySide } from "../components/compare/SideBySide";
import type { CompareChange, CompareOptions, CompareResult } from "../engine/types";
import { pickAnyFile } from "../platform/files";

const PANEL = "compare";
/** Pieces of work asked for in one call, so that progress shows and Stop is heard. */
const STRETCH = 8;

type Shown = { kind: "setup" } | { kind: "working"; done: number; total: number; changes: number } | { kind: "sides" };

interface Comparison {
  otherName: string;
  result: CompareResult;
  /** The document's revision when it was compared; after an edit the places no longer hold. */
  revision: number;
}

/** Comparing two versions of a document. */
export function useCompare({ engine, dialogs, doc, busy, run, openFile, goTo, showPanel }: FeatureArgs): Feature {
  const [shown, setShown] = useState<Shown | null>(null);
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [filter, setFilter] = useState<CompareFilter>("all");
  const stop = useRef(false);

  const forget = () => {
    setComparison(null);
    setSelected(null);
    setShown(null);
  };
  useEffect(() => {
    if (doc || !comparison) return;
    forget();
    void engine.call("compareRelease");
  }, [doc]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Work through the comparison the engine has been set up for. */
  const work = async (otherName: string, revision: number) => {
    stop.current = false;
    try {
      let progress = { done: 0, total: 0, changes: 0 };
      for (;;) {
        setShown({ kind: "working", ...progress });
        const next = await engine.call("compareStep", STRETCH);
        progress = next;
        if (next.finished || stop.current) break;
      }
      const result = await engine.call("compareResult");
      setComparison({ otherName, result, revision });
      setSelected(null);
      setFilter("all");
      showPanel(PANEL);
    } finally {
      setShown(null);
    }
  };

  const compare = (file: File, options: CompareOptions) =>
    run(async () => {
      if (!doc) return;
      setShown(null);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const started = await withPassword(dialogs, file.name, (password) => engine.call("compareStart", bytes, options, password));
      if (!started) return;
      // The engine holds the new file now; what was found against the last one no longer applies.
      forget();
      await work(file.name, doc.revision);
    }, true);

  const again = () =>
    run(async () => {
      if (!doc || !comparison) return;
      await engine.call("compareRestart", comparison.result.options);
      await work(comparison.otherName, doc.revision);
    }, true);

  const report = () =>
    run(async () => {
      if (!doc || !comparison) return;
      const bytes = await engine.call("compareReport", { open: doc.name, other: comparison.otherName });
      const name = `${doc.name.replace(/\.pdf$/i, "")} (comparison).pdf`;
      openFile({ name, data: new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "application/pdf" }) });
    }, true);

  const stale = !!comparison && comparison.revision !== doc?.revision;
  const openIs = comparison?.result.options.openIs ?? "new";
  const changes = comparison?.result.changes ?? [];
  const listed = shownBy(changes, filter);
  const chosen = listed.find((c) => c.id === selected) ?? null;

  /** Scroll the open document to a change, or for one that is only in the other, to about where it was. */
  const show = (change: CompareChange) => {
    setSelected(change.id);
    if (stale || !comparison) return;
    const [page, quads, at] = openIs === "new" ? [change.newPage, change.newQuads, change.newAt] : [change.oldPage, change.oldQuads, change.oldAt];
    if (page !== null) return goTo(page, quads[0] ? [quads[0][0], quads[0][1]] : at);
    const { pairs } = comparison.result;
    const other = openIs === "new" ? "old" : "new";
    const where = pairs.findIndex((pair) => pair[other] === (other === "old" ? change.oldPage : change.newPage));
    const near = pairs.slice(where + 1).find((pair) => pair[openIs] !== null) ?? pairs.slice(0, where).reverse().find((pair) => pair[openIs] !== null);
    if (near) goTo(near[openIs]!);
  };

  const close = () => {
    forget();
    showPanel("pages");
    void engine.call("compareRelease");
  };

  const element =
    !doc ? null : shown?.kind === "setup" ? (
      <CompareDialog
        name={doc.name}
        pageCount={doc.pages.length}
        pick={() => pickAnyFile("application/pdf,.pdf")}
        onCompare={(file, options) => void compare(file, options)}
        onClose={() => setShown(null)}
      />
    ) : shown?.kind === "working" ? (
      <CompareProgressDialog done={shown.done} total={shown.total} changes={shown.changes} onStop={() => (stop.current = true)} />
    ) : shown?.kind === "sides" && comparison && !stale && listed.length ? (
      <SideBySide engine={engine} openIs={openIs} changes={listed} change={chosen ?? listed[0]} onSelect={show} onClose={() => setShown(null)} />
    ) : null;

  return {
    menu: [
      { label: "Compare with another file…", isDisabled: !doc || busy, onClick: () => setShown({ kind: "setup" }) },
      { label: "Show comparison results", isDisabled: !comparison, onClick: () => showPanel(PANEL) },
    ],
    element,
    panels: comparison
      ? [
          {
            id: PANEL,
            label: "Comparison",
            render: () => (
              <ComparePanel
                otherName={comparison.otherName}
                openIs={openIs}
                changes={changes}
                partly={comparison.result.complete ? null : { compared: comparison.result.compared, pairs: comparison.result.pairs.length }}
                stale={stale}
                filter={filter}
                onFilter={setFilter}
                selected={selected}
                onSelect={show}
                onSideBySide={() => {
                  if (!chosen && listed.length) show(listed[0]);
                  setShown({ kind: "sides" });
                }}
                onReport={() => void report()}
                onAgain={() => void again()}
                onClose={close}
              />
            ),
          },
        ]
      : [],
    pageLayer:
      comparison && !stale
        ? (index, page) => <CompareMarks changes={listed.filter((c) => isOnPage(c, openIs, index))} side={openIs} selected={selected} page={page} />
        : undefined,
  };
}
