import { useEffect, useMemo, useRef, useState } from "react";
import type { ApplyInfo } from "./usePageTools";
import type { OpenDoc } from "./useDocument";
import { DEFAULT_SCALE } from "../components/AnnotationLayer";
import { commentSummary } from "../components/comments/summary";
import type { CommentSource } from "../components/comments/types";
import type { Dialogs } from "../components/Dialog";
import type { EngineClient } from "../engine/client";
import type { AnnotInfo, AnnotSpec, DocInfo, MeasureScale, PageComments, Point } from "../engine/types";
import { chooseSaveTarget, pickAnyFile, writePdf } from "../platform/files";

const AUTHOR_KEY = "pdf-editor.author";
const UNIT_KEY = "pdf-editor.unit";
/** Files larger than this are not attached without asking: the whole file goes into the PDF. */
const BIG_ATTACHMENT = 50 * 1024 * 1024;
const POINTS_PER_INCH = 72;

/** Scales the measuring tools offer: what a length on the page is given in. */
export const SCALES: { label: string; scale: MeasureScale }[] = [
  { label: "Inches on the page", scale: DEFAULT_SCALE },
  { label: "Millimeters on the page", scale: { pointsPerUnit: POINTS_PER_INCH / 25.4, unit: "mm" } },
  { label: "Centimeters on the page", scale: { pointsPerUnit: POINTS_PER_INCH / 2.54, unit: "cm" } },
  { label: "Points", scale: { pointsPerUnit: 1, unit: "pt" } },
];

/**
 * A scale typed as what one inch on the page stands for, such as "10 ft" or "2.5 m";
 * null when it cannot be read that way.
 */
export function parseScale(typed: string): MeasureScale | null {
  const parts = /^\s*(\d+(?:[.,]\d+)?)\s*(\p{L}[\p{L}\p{N}²³]{0,7})\s*$/u.exec(typed);
  const amount = parts ? Number(parts[1].replace(",", ".")) : 0;
  return parts && amount > 0 && Number.isFinite(amount) ? { pointsPerUnit: POINTS_PER_INCH / amount, unit: parts[2] } : null;
}

const baseName = (name: string) => name.replace(/\.pdf$/i, "");

interface Args {
  engine: EngineClient;
  dialogs: Dialogs;
  doc: OpenDoc | null;
  run: (task: () => Promise<void>) => Promise<unknown>;
  setError: (error: string) => void;
  applyInfo: ApplyInfo;
  /** Pages explicitly selected in the thumbnail panel, kept through edits. */
  selection: ReadonlySet<number>;
  selectedAnnot: { page: number; info: AnnotInfo } | null;
  setSelectedAnnot: (annot: { page: number; info: AnnotInfo } | null) => void;
  annotate: (page: number, spec: AnnotSpec) => Promise<unknown>;
}

/**
 * Reviewing: whose name comments carry, the list of comments and replies,
 * exchanging comments with other PDF programs, attached files, and the scale
 * of measurements.
 */
export function useReview({ engine, dialogs, doc, run, setError, applyInfo, selection, selectedAnnot, setSelectedAnnot, annotate }: Args) {
  // ---- Whose comments these are ---------------------------------------------

  const [author, setAuthor] = useState(() => {
    try {
      return localStorage.getItem(AUTHOR_KEY) ?? "";
    } catch {
      return "";
    }
  });
  useEffect(() => {
    void engine.call("setAuthor", author).catch(() => undefined);
  }, [engine, author]);
  const askAuthor = async () => {
    const name = await dialogs.askText({
      title: "Your name",
      message: "Your comments show this name. Other persons can then identify your comments. The program saves the name in each file where you add comments.",
      label: "Your name",
      initial: author,
    });
    if (name !== null) setAuthorName(name);
  };
  const setAuthorName = (name: string) => {
    const trimmed = name.trim().slice(0, 100);
    setAuthor(trimmed);
    try {
      localStorage.setItem(AUTHOR_KEY, trimmed);
    } catch {
      // Kept for this run only.
    }
  };

  // ---- The list of comments -------------------------------------------------

  /** The latest of what the list's actions need, for a source that stays the same object. */
  const now = useRef({ applyInfo, selection, selectedAnnot, setSelectedAnnot });
  now.current = { applyInfo, selection, selectedAnnot, setSelectedAnnot };
  const source = useMemo<CommentSource>(() => {
    /** An edit that leaves the pages, and what is selected on them, alone. */
    const edit = async (task: Promise<DocInfo>) => now.current.applyInfo(await task, { select: [...now.current.selection], keepAnnotation: true });
    return {
      load: (from, count) => engine.call("comments", from, count),
      setText: (page, id, text) => edit(engine.call("updateAnnotation", page, id, { text })),
      remove: async (page, id) => {
        await edit(engine.call("deleteAnnotation", page, id));
        const selected = now.current.selectedAnnot;
        if (selected?.page === page && selected.info.id === id) now.current.setSelectedAnnot(null);
      },
      addReply: (page, id, text) => edit(engine.call("addReply", page, id, text)),
      setReply: (page, replyId, text) => edit(engine.call("updateReply", page, replyId, text)),
      removeReply: (page, replyId) => edit(engine.call("deleteReply", page, replyId)),
    };
    // One source for each document opened: the list starts over with a new one.
  }, [engine, doc?.data]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Every comment in the document, for the summary. */
  const allComments = async (pageCount: number) => {
    const found: PageComments[] = [];
    for (let from = 0; from < pageCount; from += 200) found.push(...(await engine.call("comments", from, 200)));
    return found;
  };

  const save = async (bytes: BlobPart, name: string) => {
    const target = await chooseSaveTarget(name, true);
    if (target) await writePdf(new Blob([bytes]), name, target);
  };

  /** Save a page that lists every comment, to read, print or send. */
  const saveSummary = () =>
    run(async () => {
      if (!doc) return;
      const pages = await allComments(doc.pages.length);
      if (!pages.length) return setError("This document has no comments for a summary");
      await save(commentSummary(pages, doc.name), `${baseName(doc.name)} comments.html`);
    });

  // ---- Comments to and from other programs ----------------------------------

  const exportComments = (format: "xfdf" | "fdf") =>
    run(async () => {
      if (!doc) return;
      const bytes = await engine.call("exportComments", format, doc.name);
      await save(bytes as Uint8Array<ArrayBuffer>, `${baseName(doc.name)}.${format}`);
    });

  const importComments = () =>
    run(async () => {
      if (!doc) return;
      const file = await pickAnyFile(".xfdf,.fdf,.xml");
      if (!file) return;
      const { info, added, fieldsSet, skipped } = await engine.call("importComments", new Uint8Array(await file.arrayBuffer()));
      applyInfo(info, { select: [...selection] });
      const parts = [
        added ? `${added} ${added === 1 ? "comment" : "comments"} added` : "",
        fieldsSet ? `${fieldsSet} form ${fieldsSet === 1 ? "value" : "values"} set` : "",
      ].filter(Boolean);
      await dialogs.choose({
        title: "Comments imported",
        message:
          parts.join(", ") +
          (skipped.length
            ? `. Not imported (${skipped.length}): ${skipped.slice(0, 5).join(". ")}${skipped.length > 5 ? ". There are more items." : ""}`
            : "."),
        buttons: [{ id: "ok", label: "OK", kind: "primary" }],
      });
    });

  // ---- Attached files -------------------------------------------------------

  /** Ask for a file and pin it to the page at `at`. */
  const attachAt = async (page: number, at: Point) => {
    const file = await pickAnyFile();
    if (!file) return;
    if (file.size > BIG_ATTACHMENT) {
      const choice = await dialogs.choose({
        title: "Attach this file?",
        message: `${file.name} is ${Math.round(file.size / 1024 / 1024)} MB. The program copies the full file into the PDF. The PDF becomes larger by that amount.`,
        buttons: [
          { id: "attach", label: "Attach", kind: "primary" },
          { id: "cancel", label: "Cancel" },
        ],
      });
      if (choice !== "attach") return;
    }
    await annotate(page, { type: "FileAttachment", at, name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
  };

  // ---- Measuring ------------------------------------------------------------

  // The unit is a preference, which the program keeps. A scale for a drawing lasts while the document is open.
  const [unit, setUnitNow] = useState(() => {
    try {
      const kept = localStorage.getItem(UNIT_KEY);
      return SCALES.some((s) => s.scale.unit === kept) ? kept! : DEFAULT_SCALE.unit;
    } catch {
      return DEFAULT_SCALE.unit;
    }
  });
  const unitScale = SCALES.find((s) => s.scale.unit === unit)!.scale;
  const [drawingScale, setDrawingScale] = useState<MeasureScale | null>(null);
  const scale = drawingScale ?? unitScale;
  const setScale = setDrawingScale;
  const setUnit = (next: string) => {
    if (!SCALES.some((s) => s.scale.unit === next)) return;
    setUnitNow(next);
    try {
      localStorage.setItem(UNIT_KEY, next);
    } catch {
      // Kept for this run only.
    }
  };
  const askScale = async () => {
    const typed = await dialogs.askText({
      title: "Measurement scale",
      message: "What length does one inch on the page show? Type a number and a unit, for example 10 ft or 2.5 m.",
      label: "One inch on the page is",
      initial: `${+(POINTS_PER_INCH / scale.pointsPerUnit).toFixed(4)} ${scale.unit}`,
    });
    if (typed === null) return;
    const parsed = parseScale(typed);
    if (parsed) setScale(parsed);
    else setError(`“${typed.slice(0, 40)}” is not a scale. Type a number and a unit, for example 10 ft.`);
  };

  return { author, askAuthor, setAuthorName, source, saveSummary, exportComments, importComments, attachAt, scale, askScale, unit, setUnit, hasDrawingScale: drawingScale !== null, clearScale: () => setDrawingScale(null) };
}
