import { useEffect, useState } from "react";
import { reason } from "./reason";
import type { ApplyInfo } from "./usePageTools";
import type { OpenDoc, useDocument } from "./useDocument";
import type { Tool } from "../components/AnnotationLayer";
import { DetectDialog } from "../components/forms/DetectDialog";
import { FieldPropertiesDialog } from "../components/forms/FieldPropertiesDialog";
import type { FieldLayerProps } from "../components/forms/FieldLayer";
import type { FieldsPanelProps } from "../components/forms/FieldsPanel";
import { FormDataDialog } from "../components/forms/FormDataDialog";
import type { EngineClient } from "../engine/client";
import { formatValue } from "../engine/form-script";
import type { DocInfo, FieldProposal, FieldSummary, FieldType, FormDataFormat, FormField, FormImportResult, Point, TabOrder } from "../engine/types";
import { chooseSaveTarget, pickAnyFile, writePdf } from "../platform/files";

/** The things the Form menu can do. */
export type FormKind = "detect" | "export" | "import" | "reset";

interface Args {
  engine: EngineClient;
  doc: OpenDoc | null;
  run: ReturnType<typeof useDocument>["run"];
  applyInfo: ApplyInfo;
  /** The page being looked at, counted from 0. */
  current: number;
  /** Pages selected in the page panel, kept through an edit. */
  selection: ReadonlySet<number>;
  tool: Tool;
  setTool: (tool: Tool) => void;
  goTo: (page: number, at: Point | null) => void;
  /** Whether the list of all fields is on show, and so has to be kept up to date. */
  listing: boolean;
}

/** The kind of field a tool makes; null for every other tool. */
export const fieldTool = (tool: Tool): FieldType | null => (tool.startsWith("form:") ? (tool.slice(5) as FieldType) : null);
/** Whether a tool is one of those for preparing a form. */
export const isFormTool = (tool: Tool) => tool === "formedit" || tool.startsWith("form:");

const EXTENSION: Record<FormDataFormat, string> = { fdf: "fdf", xfdf: "xfdf", csv: "csv", txt: "txt", json: "json" };
const baseName = (name: string) => name.replace(/\.pdf$/i, "");

type Shown =
  | { kind: "properties"; page: number; field: FormField; names: { name: string; type: FieldType }[] }
  | { kind: "detect"; proposals: { page: number; items: FieldProposal[] }[] | null; done: number }
  | { kind: "export"; summary: { name: string; values: string[] }[] }
  | { kind: "imported"; result: FormImportResult };

/**
 * Preparing a form: making fields, arranging them, setting their properties
 * and order, finding where fields belong, and moving a form's data in and
 * out. Holds what is selected and the dialog on show, and carries out each
 * change as one step that can be undone.
 */
export function useForms({ engine, doc, run, applyInfo, current, selection, tool, setTool, goTo, listing }: Args) {
  const [selected, setSelected] = useState<{ page: number; ids: number[] } | null>(null);
  const [shown, setShown] = useState<Shown | null>(null);
  const [working, setWorking] = useState(false);
  const [all, setAll] = useState<FieldSummary[]>([]);
  const [orders, setOrders] = useState<Map<number, TabOrder>>(new Map());
  const [calculation, setCalculation] = useState<string[]>([]);
  const revision = doc?.revision ?? 0;
  const pageCount = doc?.pages.length ?? 0;

  // The list of every field, for the panel: read again whenever the document changes.
  useEffect(() => {
    if (!listing || !pageCount) return;
    let stale = false;
    void (async () => {
      try {
        const fields = await engine.call("allFields");
        const pages = [...new Set(fields.map((f) => f.page))];
        const found = await Promise.all(pages.map(async (page) => [page, (await engine.call("tabOrder", page)).order] as const));
        const order = await engine.call("calculationOrder");
        if (stale) return;
        setAll(fields);
        setOrders(new Map(found));
        setCalculation(order);
      } catch (err) {
        console.error("Reading the form fields failed", err);
      }
    })();
    return () => {
      stale = true;
    };
  }, [engine, listing, revision, pageCount]);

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

  const openProperties = (page: number, id: number) =>
    run(async () => {
      const [fields, everything] = await Promise.all([engine.call("formFields", page), engine.call("allFields")]);
      const field = fields.find((f) => f.id === id);
      if (!field) throw new Error("That form field no longer exists");
      // One entry a name: the widgets of a radio group share theirs.
      const names = [...new Map(everything.map((f) => [f.name, { name: f.name, type: f.type }])).values()];
      setShown({ kind: "properties", page, field, names });
    });

  const remove = (page: number, ids: number[]) => {
    setSelected(null);
    void change(() => engine.call("deleteFields", page, ids));
  };

  // ---- On the page ---------------------------------------------------------------

  const fieldsOn = (page: number): Omit<FieldLayerProps, "page" | "scale" | "turn" | "fields"> => ({
    selected: selected?.page === page ? selected.ids : [],
    onSelect: (ids) => setSelected(ids.length ? { page, ids } : null),
    adding: fieldTool(tool),
    onCreate: (type, bounds) =>
      void change(async () => {
        const { info, ids } = await engine.call("addFields", page, [{ type, bounds }]);
        setSelected({ page, ids });
        return info;
      }),
    onCreateCancel: () => setTool("formedit"),
    onChange: (changes) => void change(() => engine.call("updateFields", page, changes.map(({ id, bounds }) => ({ id, patch: { bounds } })))),
    onEdit: (field) => void openProperties(page, field.id),
    onDelete: (ids) => remove(page, ids),
    onDuplicate: (ids, offset) =>
      void change(async () => {
        const made = await engine.call("duplicateFields", page, ids, offset);
        setSelected({ page, ids: made.ids });
        return made.info;
      }),
    showOrder: true,
    busy: working,
  });

  // ---- The list of all fields ----------------------------------------------------

  const panel: FieldsPanelProps = {
    fields: all,
    pageCount,
    selected,
    onSelect: (page, ids) => {
      setSelected(ids.length ? { page, ids } : null);
      if (!isFormTool(tool)) setTool("formedit");
      if (page !== current) goTo(page, null);
    },
    onRename: (page, id, name) => void change(() => engine.call("updateFields", page, [{ id, patch: { name } }])),
    onDelete: remove,
    onEdit: (page, id) => void openProperties(page, id),
    onReorder: (page, ids) => void change(() => engine.call("setTabOrder", page, "manual", ids)),
    tabOrder: (page) => orders.get(page),
    onTabOrder: (page, order) => void change(() => engine.call("setTabOrder", page, order)),
    calculationOrder: calculation,
    onCalculationOrder: (names) => void change(() => engine.call("setCalculationOrder", names)),
    busy: working,
  };

  // ---- The Form menu -------------------------------------------------------------

  /** Look through every page for places where fields belong, showing what is found as it comes. */
  const detect = async () => {
    setShown({ kind: "detect", proposals: null, done: 0 });
    const found: { page: number; items: FieldProposal[] }[] = [];
    try {
      for (let page = 0; page < pageCount; page++) {
        const items = await engine.call("detectFields", page);
        if (items.length) found.push({ page, items });
        let closed = false;
        setShown((s) => {
          closed = s?.kind !== "detect";
          return closed ? s : { kind: "detect", proposals: null, done: page + 1 };
        });
        if (closed) return;
      }
      setShown((s) => (s?.kind === "detect" ? { kind: "detect", proposals: found, done: pageCount } : s));
    } catch (err) {
      setShown(null);
      void run(() => Promise.reject(new Error(`The program cannot find the fields. ${reason(err)}`)));
    }
  };

  const accept = (proposals: { page: number; items: FieldProposal[] }[], chosen: { page: number; indices: number[] }[]) => {
    setShown(null);
    setTool("formedit");
    void (async () => {
      // One step a page, so that a page's fields can be taken back without the others'. The printed
      // form already draws each line and box, so the fields get no border of their own.
      for (const { page, indices } of chosen) {
        const items = proposals.find((p) => p.page === page)?.items ?? [];
        const wanted = indices.map((i) => items[i]).filter(Boolean).map(({ type, bounds, props }) => ({ type, bounds, props: type === "button" ? props : { borderColor: null, ...props } }));
        if (wanted.length && !(await change(async () => (await engine.call("addFields", page, wanted)).info, true))) return;
      }
    })();
  };

  const exportData = (format: FormDataFormat) => {
    setShown(null);
    void run(async () => {
      if (!doc) return;
      const bytes = await engine.call("exportFormData", format, doc.name);
      const name = `${baseName(doc.name)} data.${EXTENSION[format]}`;
      const where = await chooseSaveTarget(name, true);
      if (where) await writePdf(new Blob([bytes as Uint8Array<ArrayBuffer>]), name, where);
    });
  };

  const open = (kind: FormKind) => {
    if (!doc) return;
    if (kind === "detect") return void detect();
    if (kind === "reset") return void change(() => engine.call("resetForm"));
    if (kind === "export") return void run(async () => setShown({ kind: "export", summary: await engine.call("formDataSummary") }));
    return void run(async () => {
      const file = await pickAnyFile(".fdf,.xfdf,.csv,.txt,.json,.xml");
      if (!file) return;
      const bytes = new Uint8Array(await file.arrayBuffer());
      await change(async () => {
        const { info, ...result } = await engine.call("importFormData", bytes, file.name);
        setShown({ kind: "imported", result });
        return info;
      });
    });
  };

  const close = () => setShown(null);
  const element =
    shown?.kind === "properties" ? (
      <FieldPropertiesDialog
        open
        field={shown.field}
        fieldNames={shown.names}
        preview={(format, sample) => formatValue(format, sample).text}
        onApply={(patch) => {
          const { page, field } = shown;
          setShown(null);
          void change(() => engine.call("updateFields", page, [{ id: field.id, patch }]));
        }}
        onClose={close}
        busy={working}
      />
    ) : shown?.kind === "detect" ? (
      <DetectDialog
        open
        pages={{ from: 0, count: pageCount }}
        proposals={shown.proposals}
        progress={{ done: shown.done, total: pageCount }}
        onAccept={(chosen) => accept(shown.proposals ?? [], chosen)}
        onClose={close}
      />
    ) : shown?.kind === "export" ? (
      <FormDataDialog open mode="export" summary={shown.summary} onExport={exportData} onClose={close} />
    ) : shown?.kind === "imported" ? (
      <FormDataDialog open mode="import-result" result={shown.result} onClose={close} />
    ) : null;

  return { fieldsOn, panel, open, element, working, clear: () => setSelected(null) };
}
