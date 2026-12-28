import { useEffect, useState } from "react";
import type { ApplyInfo } from "./usePageTools";
import type { OpenDoc, useDocument } from "./useDocument";
import type { Tool } from "../components/AnnotationLayer";
import { HiddenInfoDialog } from "../components/protect/HiddenInfoDialog";
import { RedactApplyDialog } from "../components/protect/RedactApplyDialog";
import { RedactFindDialog } from "../components/protect/RedactFindDialog";
import type { RedactLayerProps } from "../components/protect/RedactLayer";
import { RedactLookDialog } from "../components/protect/RedactLookDialog";
import { SecurityDialog } from "../components/protect/SecurityDialog";
import type { EngineClient } from "../engine/client";
import { PERMISSION_LABELS, checkSettings } from "../engine/security";
import type { DocInfo, HiddenItem, HiddenKind, Quad, RedactLook, RedactMark, RedactResult, SecurityInfo } from "../engine/types";

/** The things the Protect menu can do. */
export type ProtectKind = "security" | "find" | "pages" | "apply" | "hidden";

interface Args {
  engine: EngineClient;
  doc: OpenDoc | null;
  run: ReturnType<typeof useDocument>["run"];
  applyInfo: ApplyInfo;
  /** Ask for a password; null when the user backs out. */
  askPassword: (options: { title: string; message: string }) => Promise<string | null>;
  /** Asks before something that would make the document's signatures invalid. */
  confirmRewrite: (what: string) => Promise<boolean>;
  /** The page being looked at, counted from 0. */
  current: number;
  /** Pages selected in the page panel, kept through an edit. */
  selection: ReadonlySet<number>;
  tool: Tool;
  setTool: (tool: Tool) => void;
}

/** Whether a tool is one of those for marking what to redact. */
export const isRedactTool = (tool: Tool) => tool === "redact" || tool === "redacttext";

/**
 * What taking away hidden information along with a redaction removes. Left
 * out are the kinds that change how the document works (bookmarks, links,
 * form fields) or how it can be searched (the text behind a scan): those are
 * for the user to choose, under Remove hidden information.
 */
const WITH_REDACTION: HiddenKind[] = ["metadata", "attachments", "comments", "hiddenLayers", "thumbnails", "leftovers"];

type Shown =
  | { kind: "security"; info: SecurityInfo }
  | { kind: "find" }
  | { kind: "look"; page: number; ids: number[]; look: RedactLook }
  | { kind: "apply"; hidden: HiddenItem[] | null; result?: RedactResult & { leftBehind: { page: number; text: string }[] } }
  | { kind: "hidden"; items: HiddenItem[] | null; removed?: Partial<Record<HiddenKind, number>> };

/**
 * Protecting a document: a password and what readers may do, marking and
 * applying redactions, and removing what is hidden in it. Holds the marks,
 * what is selected and the dialog on show.
 */
export function useProtect({ engine, doc, run, applyInfo, askPassword, confirmRewrite, current, selection, tool, setTool }: Args) {
  const [marks, setMarks] = useState<RedactMark[]>([]);
  const [selected, setSelected] = useState<{ page: number; ids: number[] } | null>(null);
  const [look, setLook] = useState<Partial<RedactLook>>({});
  const [shown, setShown] = useState<Shown | null>(null);
  const [working, setWorking] = useState(false);
  const revision = doc?.revision ?? 0;
  const pageCount = doc?.pages.length ?? 0;
  const watching = isRedactTool(tool) || shown?.kind === "apply" || shown?.kind === "find";

  // The marks of the whole document: read again whenever it changes, while they are being worked on.
  useEffect(() => {
    if (!watching || !pageCount) return;
    let stale = false;
    engine
      .call("redactMarks")
      .then((found) => !stale && setMarks(found))
      .catch((err) => console.error("Reading the redaction marks failed", err));
    return () => {
      stale = true;
    };
  }, [engine, watching, revision, pageCount]);

  /** Make a change, taking on the document as the engine reports it afterwards. */
  const change = async (task: () => Promise<DocInfo>, showBusy = false) => {
    if (working) return false;
    setWorking(true);
    try {
      return await run(async () => applyInfo(await task(), { select: [...selection], keepAnnotation: true }), showBusy);
    } finally {
      setWorking(false);
    }
  };

  const addMark = (page: number, quads: Quad[]) =>
    change(async () => {
      const { info, ids } = await engine.call("addRedactMarks", [{ page, quads, look }]);
      setSelected({ page, ids });
      return info;
    });

  // ---- On the page ---------------------------------------------------------------

  const marksOn = (page: number): Omit<RedactLayerProps, "page" | "scale" | "turn"> => ({
    marks: marks.filter((m) => m.page === page),
    selected: selected?.page === page ? selected.ids : [],
    onSelect: (ids) => setSelected(ids.length ? { page, ids } : null),
    drawing: tool === "redact",
    onCreate: (quads) => void addMark(page, quads),
    onChange: (id, quads) => void change(() => engine.call("updateRedactMark", page, id, { quads })),
    onDelete: (ids) => {
      setSelected(null);
      void change(() => engine.call("removeRedactMarks", page, ids));
    },
    onLook: (ids) => {
      const first = marks.find((m) => m.page === page && ids.includes(m.id));
      if (first) setShown({ kind: "look", page, ids, look: first.look });
    },
    busy: working,
  });

  // ---- The Protect menu ----------------------------------------------------------

  const open = (kind: ProtectKind) => {
    if (!doc) return;
    if (kind === "security") return void run(async () => setShown({ kind: "security", info: await engine.call("security") }));
    if (kind === "find") return setShown({ kind: "find" });
    if (kind === "pages") {
      const pages = selection.size ? [...selection].sort((a, b) => a - b) : [current];
      setTool("redact");
      return void change(() => engine.call("redactPages", pages, look));
    }
    if (kind === "apply") {
      setShown({ kind: "apply", hidden: null });
      return void run(async () => {
        const [all, hidden] = await Promise.all([engine.call("redactMarks"), engine.call("inspectHidden")]);
        setMarks(all);
        setShown((s) => (s?.kind === "apply" ? { ...s, hidden } : s));
      });
    }
    setShown({ kind: "hidden", items: null });
    return void run(async () => {
      const items = await engine.call("inspectHidden");
      setShown((s) => (s?.kind === "hidden" ? { ...s, items } : s));
    }).then((ok) => !ok && setShown(null));
  };

  const applyMarks = ({ alsoRemoveHidden }: { alsoRemoveHidden: boolean }) =>
    void change(async () => {
      if (!(await confirmRewrite("A redaction"))) throw new Error("The program redacted nothing. It kept the signatures of the document.");
      const { info, ...result } = await engine.call("applyRedactions");
      let last = info;
      if (alsoRemoveHidden && !result.leftBehind.length) {
        const found = (await engine.call("inspectHidden")).map((item) => item.kind).filter((k) => WITH_REDACTION.includes(k));
        if (found.length) last = (await engine.call("removeHidden", found)).info;
      }
      setSelected(null);
      setShown((s) => (s?.kind === "apply" ? { ...s, result } : s));
      return last;
    }, true).then((ok) => !ok && setShown(null));

  const close = () => setShown(null);
  const element =
    shown?.kind === "security" ? (
      <SecurityDialog
        open
        info={shown.info}
        labels={PERMISSION_LABELS}
        check={checkSettings}
        onApply={(settings) => {
          setShown(null);
          void change(async () => {
            if (!(await confirmRewrite("A change of the protection"))) throw new Error("The protection did not change. The program kept the signatures of the document.");
            return engine.call("setSecurity", settings);
          });
        }}
        onUnlock={() => {
          setShown(null);
          void (async () => {
            const password = await askPassword({ title: "Permissions password", message: `Type the permissions password of ${doc?.name ?? "this document"}. Then you can change the document without limits.` });
            if (password === null) return;
            const ok = await change(() => engine.call("unlock", password));
            if (ok) open("security");
          })();
        }}
        onClose={close}
      />
    ) : shown?.kind === "find" ? (
      <RedactFindDialog
        open
        pageCount={pageCount}
        current={current}
        find={(patterns, pages) => engine.call("findToRedact", pages, patterns)}
        onMark={(hits) => {
          setShown(null);
          setTool("redact");
          void change(async () => (await engine.call("addRedactMarks", hits.map(({ page, quads }) => ({ page, quads, look })))).info, true);
        }}
        onClose={close}
      />
    ) : shown?.kind === "look" ? (
      <RedactLookDialog
        open
        look={shown.look}
        count={shown.ids.length}
        onApply={(next, asDefault) => {
          const { page, ids } = shown;
          setShown(null);
          if (asDefault) setLook(next);
          void change(async () => {
            let info: DocInfo | undefined;
            for (const id of ids) info = await engine.call("updateRedactMark", page, id, { look: next });
            return info!;
          });
        }}
        onClose={close}
      />
    ) : shown?.kind === "apply" ? (
      <RedactApplyDialog open marks={marks} pageCount={pageCount} hidden={shown.hidden} onApply={applyMarks} result={shown.result} onClose={close} />
    ) : shown?.kind === "hidden" ? (
      <HiddenInfoDialog
        open
        items={shown.items}
        onRemove={(kinds) =>
          void change(async () => {
            if (!(await confirmRewrite("The removal of hidden data"))) throw new Error("The program removed nothing. It kept the signatures of the document.");
            const { info, removed } = await engine.call("removeHidden", kinds);
            setShown((s) => (s?.kind === "hidden" ? { ...s, removed } : s));
            return info;
          }, true)
        }
        removed={shown.removed}
        onClose={close}
      />
    ) : null;

  return { marksOn, addTextMark: addMark, open, element, working, marked: marks.length, clear: () => setSelected(null) };
}
