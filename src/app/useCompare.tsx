import { useEffect, useRef, useState } from "react";
import type { Feature, FeatureArgs } from "./feature";
import { withPassword } from "./useDocument";
import { CompareDialog, CompareProgressDialog } from "../components/compare/CompareDialog";
import { ComparePanel, shownBy, type CompareFilter } from "../components/compare/ComparePanel";
import { CompareMarks, isOnPage } from "../components/compare/marks";
import { SideBySide } from "../components/compare/SideBySide";
import type { CompareChange, CompareOptions, CompareResult, CompareSession } from "../engine/types";
import { pickAnyFile } from "../platform/files";

const PANEL = "compare";
/**
 * About how long one call for more work is to take, in milliseconds: long
 * enough that the calls and the redrawing of progress cost little, short
 * enough that progress shows and Stop is heard.
 */
const STRETCH_MS = 150;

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
  const stop = useRef<AbortController | null>(null);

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
  const work = async (otherName: string, revision: number, session: CompareSession, options: CompareOptions) => {
    const stopper = (stop.current = new AbortController());
    try {
      setShown({ kind: "working", done: 0, total: 0, changes: 0 });
      let told = performance.now();
      // The pages are read several at a time where that is worth it.
      await engine.compareRead(
        session,
        options,
        (done, total) => {
          if (performance.now() - told < STRETCH_MS) return;
          told = performance.now();
          setShown({ kind: "working", done, total, changes: 0 });
        },
        stopper.signal,
      );
      let count = 8;
      while (!stopper.signal.aborted) {
        const began = performance.now();
        const next = await engine.call("compareStep", count);
        if (next.finished) break;
        setShown({ kind: "working", ...next });
        // As many pieces next time as would have taken the time aimed at, growing no more than fourfold.
        count = Math.max(1, Math.min(4 * count, Math.round((count * STRETCH_MS) / Math.max(1, performance.now() - began))));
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
      await work(file.name, doc.revision, started, options);
    }, true);

  const again = () =>
    run(async () => {
      if (!doc || !comparison) return;
      const { options } = comparison.result;
      const session = await engine.call("compareRestart", options);
      await work(comparison.otherName, doc.revision, session, options);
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
      <CompareProgressDialog done={shown.done} total={shown.total} changes={shown.changes} onStop={() => stop.current?.abort()} />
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
