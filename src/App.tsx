import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnnotationLayer,
  isParagraph, FREE_TEXT_SIZE, type Tool } from "./components/AnnotationLayer";
import { AppShell } from "@astryxdesign/core/AppShell";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { ResizeHandle, useResizable } from "@astryxdesign/core/Resizable";
import { Toolbar } from "@astryxdesign/core/Toolbar";
import { useDialogs, type Dialogs } from "./components/Dialog";
import { ExtractDialog, InsertDialog } from "./components/PageDialogs";
import { ToolRail } from "./components/ToolRail";
import { PageCanvas } from "./components/PageCanvas";
import { gapAt, slotAt as layoutSlotAt, useVisibleRange } from "./components/virtual";
import {
  SignatureDialog,
  loadSignature,
  storeSignature,
  type Signature,
} from "./components/SignatureDialog";
import { EngineClient } from "./engine/client";
import {
  MISSING_GLYPHS,
  PASSWORD_REQUIRED,
  type AnnotInfo,
  type AnnotSpec,
  type DocInfo,
  type PageInfo,
  type Point,
  type Quad,
  type Rect,
  type Rgb,
  type TextLine,
  type TextParagraph,
  type TextPart,
} from "./engine/types";
import { findSystemFont, guardWindowClose, isDesktop, readClipboard } from "./platform/desktop";
import {
  chooseSaveTarget,
  ensureWritable,
  pickPdf,
  readFile,
  writePdf,
  writeSave,
  type OpenedFile,
  type SaveTarget,
} from "./platform/files";

// Kept across hot reloads in development, so that editing this file does not
// leave the UI talking to a fresh engine with no document open.
const engine: EngineClient = import.meta.hot
  ? (import.meta.hot.data.engine ??= new EngineClient())
  : new EngineClient();

const PT_TO_CSS = 96 / 72;
const PAGE_GAP = 16;
/** Space around a thumbnail's picture: its padding and border, the page number under it, and the gap to the next. */
const THUMB_EXTRA = 34;
const THUMB_GAP = 6;
const THUMB_MARGIN = 10;
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 8;
const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.25, 1.5, 2, 3, 4, 6, 8];

/** Tools that stay active after use, because they are usually used repeatedly. */
const STICKY_TOOLS: Tool[] = ["highlight", "underline", "strikeout", "ink", "check", "cross"];
const MARKUP_TOOLS: Tool[] = ["highlight", "underline", "strikeout"];

const PALETTE: { name: string; rgb: Rgb }[] = [
  { name: "Yellow", rgb: [1, 0.9, 0] },
  { name: "Green", rgb: [0.3, 0.85, 0.3] },
  { name: "Blue", rgb: [0.2, 0.5, 1] },
  { name: "Red", rgb: [0.9, 0.1, 0.1] },
  { name: "Orange", rgb: [1, 0.55, 0] },
  { name: "Black", rgb: [0, 0, 0] },
];
/** A keyboard shortcut, shown at the end of a menu row. */
const key = (keys: string) => <span className="menu-key">{keys}</span>;

/** Width of the strip of tool buttons, in CSS pixels. */
const RAIL_WIDTH = 48;
const STROKE_WIDTHS = [1, 2, 4, 8];
/** Shapes for the check mark and cross tools, in a unit square. */
const MARKS: Record<"check" | "cross", Point[][]> = {
  check: [[[0, 0.55], [0.35, 1], [1, 0]]],
  cross: [[[0, 0], [1, 1]], [[1, 0], [0, 1]]],
};
const MARK_SIZE = 12;
/** Width a signature is placed at, in points; it can be resized afterwards. */
const SIGNATURE_WIDTH = 150;
const BLACK: Rgb = [0, 0, 0];

const dataUrlBytes = (dataUrl: string) =>
  Uint8Array.from(atob(dataUrl.slice(dataUrl.indexOf(",") + 1)), (c) => c.charCodeAt(0));


interface OpenDoc {
  name: string;
  handle?: FileSystemFileHandle;
  /** The file as it was opened or last written. */
  data: Blob;
  pages: PageInfo[];
  canUndo: boolean;
  canRedo: boolean;
  /** Bumped on every edit so page canvases re-render. */
  revision: number;
  /** The document has edits since it was last opened or saved. */
  dirty: boolean;
  /** A save was produced but could not be written to disk. */
  unwritten: boolean;
}

const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));
const sorted = (pages: Iterable<number>) => [...pages].sort((a, b) => a - b);
const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);

/** Run `attempt`, prompting for a password for as long as the engine asks for one. */
async function withPassword<T>(
  dialogs: Dialogs,
  name: string,
  attempt: (password?: string) => Promise<T>,
): Promise<T | null> {
  let password: string | undefined;
  for (;;) {
    try {
      return await attempt(password);
    } catch (err) {
      if ((err as Error).message !== PASSWORD_REQUIRED) throw err;
      const entered = await dialogs.askPassword({
        title: password === undefined ? "Password required" : "Wrong password",
        message: `Enter the password for ${name}.`,
      });
      if (entered === null) return null;
      password = entered;
    }
  }
}

export function App() {
  const [doc, setDoc] = useState<OpenDoc | null>(null);
  const [zoom, setZoom] = useState(1);
  /** The page in the middle of the viewer. */
  const [current, setCurrent] = useState(0);
  /** Pages explicitly selected in the thumbnail panel (Ctrl/Shift+click). */
  const [selection, setSelection] = useState<ReadonlySet<number>>(new Set());
  const [pageInput, setPageInput] = useState("1");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [viewer, setViewer] = useState<HTMLElement | null>(null);
  const [thumbs, setThumbs] = useState<HTMLElement | null>(null);
  /** Gap in the thumbnail list that a drag would drop into. */
  const [dropSlot, setDropSlot] = useState<number | null>(null);
  const dialogs = useDialogs();
  const [tool, setTool] = useState<Tool>("select");
  /** Text markup and drawn annotations each remember their own color. */
  const [colors, setColors] = useState<{ markup: Rgb; draw: Rgb }>({
    markup: PALETTE[0].rgb,
    draw: PALETTE[3].rgb,
  });
  const [strokeWidth, setStrokeWidth] = useState(2);
  const [selectedAnnot, setSelectedAnnot] = useState<{ page: number; info: AnnotInfo } | null>(null);
  const [textSelection, setTextSelection] = useState<{ page: number; quads: Quad[]; text: string } | null>(null);
  /** The signature the Sign tool will place. */
  const [signature, setSignature] = useState<Signature | null>(null);
  const [signing, setSigning] = useState(false);

  /** Where to restore the scroll position to after a zoom change. */
  const zoomAnchor = useRef<{ page: number; fraction: number } | null>(null);
  /** Page to scroll to once the next layout is in place. */
  const pendingScroll = useRef<number | null>(null);
  /** Pages being dragged within the thumbnail panel. */
  const dragging = useRef<number[] | null>(null);
  /** Anchor page for Shift+click range selection. */
  const rangeAnchor = useRef(0);

  const cssScale = zoom * PT_TO_CSS;
  const pageCount = doc?.pages.length ?? 0;
  const unsaved = !!doc && (doc.dirty || doc.unwritten);
  /** Pages the toolbar's page tools act on. */
  const targets = selection.size ? sorted(selection) : [current];

  /** Top offset and height of every page inside the scrolling viewer. */
  const layout = useMemo(() => {
    let top = PAGE_GAP;
    return (doc?.pages ?? []).map((page) => {
      const height = Math.round(page.height * cssScale);
      const entry = { top, height };
      top += height + PAGE_GAP;
      return entry;
    });
  }, [doc?.pages, cssScale]);

  const pageAt = (offset: number) => layoutSlotAt(layout, offset);
  /** Height of everything in the viewer, and the width of its widest page. */
  const viewerSize = useMemo(() => {
    const last = layout[layout.length - 1];
    const widest = (doc?.pages ?? []).reduce((w, p) => Math.max(w, p.width), 0);
    return { height: last ? last.top + last.height + PAGE_GAP : 0, width: Math.round(widest * cssScale) + PAGE_GAP * 2 };
  }, [layout, doc?.pages, cssScale]);
  const [firstPage, lastPage] = useVisibleRange(viewer, layout);

  /** Run a user action, showing any failure in the error bar. */
  const run = async (task: () => Promise<void>, showBusy = false): Promise<boolean> => {
    setError(null);
    if (showBusy) setBusy(true);
    try {
      await task();
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      if (showBusy) setBusy(false);
    }
  };

  /** Take on the document state the engine reports after an edit. */
  const applyInfo = (
    info: DocInfo,
    options: { select?: number[]; scrollTo?: number; keepAnnotation?: boolean } = {},
  ) => {
    setDoc(
      (d) =>
        d && {
          ...d,
          pages: info.pages,
          canUndo: info.canUndo,
          canRedo: info.canRedo,
          dirty: info.dirty,
          revision: d.revision + 1,
        },
    );
    setSelection(new Set(options.select));
    if (!options.keepAnnotation) setSelectedAnnot(null);
    setTextSelection(null);
    setCurrent((c) => Math.min(c, info.pages.length - 1));
    if (options.scrollTo !== undefined) pendingScroll.current = options.scrollTo;
  };

  // ---- Opening and saving ------------------------------------------------

  const load = (file: OpenedFile) =>
    run(async () => {
      const info = await withPassword(dialogs, file.name, (password) =>
        engine.call("open", file.data, password),
      );
      if (!info) return;
      setDoc({
        name: file.name,
        handle: file.handle,
        data: file.data,
        pages: info.pages,
        canUndo: info.canUndo,
        canRedo: info.canRedo,
        revision: 0,
        dirty: info.dirty,
        unwritten: false,
      });
      setSelection(new Set());
      setSelectedAnnot(null);
      setTextSelection(null);
      setCurrent(0);
      viewer?.scrollTo({ top: 0 });
    }, true);

  /**
   * Check it is fine to drop the current document, offering to save unsaved
   * changes first. Resolves to false if the user wants to stay.
   */
  const confirmDiscard = async (): Promise<boolean> => {
    if (!doc || !unsaved) return true;
    const choice = await dialogs.choose({
      title: "Unsaved changes",
      message: `Save changes to ${doc.name}?`,
      buttons: [
        { id: "save", label: "Save", kind: "primary" },
        { id: "discard", label: "Don't save" },
        { id: "cancel", label: "Cancel" },
      ],
    });
    if (choice === "save") return save();
    return choice === "discard";
  };

  const open = () =>
    run(async () => {
      if (!(await confirmDiscard())) return;
      const file = await pickPdf();
      if (file) await load(file);
    });

  /** Resolves to true once the document has been written to disk. */
  const save = async (saveAs = false, optimize = false): Promise<boolean> => {
    let written = false;
    const ok = await run(async () => {
      if (!doc) return;
      // Settle where the file goes first: the pickers and permission prompt
      // must come straight from the click, and a canceled dialog should cost
      // nothing.
      let target: SaveTarget | null;
      if (doc.handle && !saveAs) {
        if (!(await ensureWritable(doc.handle))) return;
        target = doc.handle;
      } else {
        target = await chooseSaveTarget(doc.name);
      }
      if (!target) return;
      const name = target === "download" ? doc.name : target.name;
      const result = await engine.call("save", { optimize });
      applyInfo(result.info, { select: [...selection], keepAnnotation: true });
      let onDisk: Blob | null;
      try {
        onDisk = await writeSave(result, name, target, doc.data, target === doc.handle);
      } catch (err) {
        setDoc((d) => d && { ...d, unwritten: true });
        throw new Error(`Could not write ${name}: ${(err as Error).message}`);
      }
      setDoc(
        (d) =>
          d && {
            ...d,
            name,
            handle: target === "download" ? d.handle : target,
            data: onDisk ?? d.data,
            unwritten: false,
          },
      );
      written = true;
      // A large document is read from its file as needed, and the file has
      // just changed under it.
      if (onDisk && result.reread === "same") await engine.call("rebase", onDisk);
      if (onDisk && result.reread === "replaced") {
        applyInfo(await engine.call("rebase", onDisk, true), { select: [...selection], keepAnnotation: true });
      }
    }, true);
    return ok && written;
  };

  // ---- Page tools --------------------------------------------------------

  const undo = () => run(async () => applyInfo(await engine.call("undo")));
  const redo = () => run(async () => applyInfo(await engine.call("redo")));

  const rotate = (degrees: number) =>
    run(async () =>
      applyInfo(await engine.call("rotatePages", targets, degrees), { select: [...selection] }),
    );

  const remove = () => run(async () => applyInfo(await engine.call("deletePages", targets)));

  /** Move pages to the gap before page `slot` (in the current numbering). */
  const move = (pages: number[], slot: number) =>
    run(async () => {
      const contiguous = pages[pages.length - 1] - pages[0] === pages.length - 1;
      if (contiguous && slot >= pages[0] && slot <= pages[pages.length - 1] + 1) return;
      const info = await engine.call("movePages", pages, slot);
      const landed = slot - pages.filter((p) => p < slot).length;
      applyInfo(info, { select: pages.length > 1 ? range(landed, pages.length) : [] });
    });

  const insertFile = (file: OpenedFile, at: number) =>
    run(async () => {
      const bytes = new Uint8Array(await file.data.arrayBuffer());
      const info = await withPassword(dialogs, file.name, (password) =>
        engine.call("insertPdf", bytes, at, password),
      );
      if (!info) return;
      const added = info.pages.length - pageCount;
      applyInfo(info, { select: added > 1 ? range(at, added) : [], scrollTo: at });
    }, true);

  /** Insert another PDF's pages at gap `at`, once the user has picked the file. */
  const insertAt = (at: number) =>
    run(async () => {
      const file = await pickPdf();
      if (file) await insertFile(file, at);
    });

  const extract = (pages: number[]) =>
    run(async () => {
      if (!doc) return;
      const base = doc.name.replace(/\.pdf$/i, "");
      const suffix = pages.length === 1 ? `page-${pages[0] + 1}` : "extract";
      const target = await chooseSaveTarget(`${base}-${suffix}.pdf`);
      if (!target) return;
      const bytes = await engine.call("extractPages", pages);
      await writePdf(bytes, target === "download" ? `${base}-${suffix}.pdf` : target.name, target);
    }, true);

  // ---- Annotations --------------------------------------------------------

  const colorGroup = MARKUP_TOOLS.includes(tool) ? "markup" : "draw";
  /** The color the swatches show as active. */
  const activeColor =
    tool === "select" && selectedAnnot ? selectedAnnot.info.color : colors[colorGroup];

  const annotate = (page: number, spec: AnnotSpec) =>
    run(async () => {
      applyInfo(await engine.call("addAnnotation", page, spec), { select: [...selection] });
      if (!STICKY_TOOLS.includes(tool)) setTool("select");
    });

  const moveAnnotation = (page: number, id: number, dx: number, dy: number) =>
    run(async () =>
      applyInfo(await engine.call("moveAnnotation", page, id, dx, dy), {
        select: [...selection],
        keepAnnotation: true,
      }),
    );

  const editAnnotationText = (page: number, id: number, text: string) =>
    run(async () =>
      applyInfo(await engine.call("updateAnnotation", page, id, { text }), {
        select: [...selection],
        keepAnnotation: true,
      }),
    );

  const deleteAnnotation = () =>
    run(async () => {
      if (!selectedAnnot) return;
      const { page, info } = selectedAnnot;
      applyInfo(await engine.call("deleteAnnotation", page, info.id), { select: [...selection] });
    });

  /** Put the selected page text on the clipboard. */
  const copy = () =>
    run(async () => {
      if (textSelection) await navigator.clipboard.writeText(textSelection.text);
    });

  /** Paste from the Edit menu, which has to ask the system for the clipboard. */
  const paste = async () => {
    let content: Awaited<ReturnType<typeof readClipboard>>;
    try {
      content = await readClipboard();
    } catch {
      return setError("The clipboard could not be read. Press Ctrl+V instead.");
    }
    if (!content) return setError("There is no text or picture on the clipboard to paste");
    await ("text" in content ? pasteText(content.text) : pasteImage(content.image));
  };

  /** Add a picture to the middle of the current page, as a stamp that can be moved and resized. */
  const pasteImage = (picture: Blob) =>
    run(async () => {
      if (!doc) return;
      let bitmap: ImageBitmap;
      try {
        bitmap = await createImageBitmap(picture);
      } catch {
        throw new Error("The picture on the clipboard is not one this app can read");
      }
      const { width: w, height: h } = bitmap;
      // PDFs hold PNG and JPEG data; anything else is redrawn as a PNG.
      let png = picture;
      if (picture.type !== "image/png" && picture.type !== "image/jpeg") {
        const canvas = document.createElement("canvas");
        [canvas.width, canvas.height] = [w, h];
        canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
        png = await new Promise<Blob>((resolve, reject) =>
          canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("The picture could not be converted"))), "image/png"),
        );
      }
      bitmap.close();
      const page = doc.pages[current];
      // Screen pixels are 1/96 inch and points 1/72; shrink to fit the page with a margin.
      const scale = Math.min(0.75, (page.width * 0.8) / w, (page.height * 0.8) / h);
      const [width, height] = [w * scale, h * scale];
      const [left, top] = [(page.width - width) / 2, (page.height - height) / 2];
      applyInfo(
        await engine.call("addAnnotation", current, {
          type: "Stamp",
          rect: [left, top, left + width, top + height],
          image: new Uint8Array(await png.arrayBuffer()),
        }),
        { select: [...selection] },
      );
      setTool("select");
    });

  /** Add text to the current page as a text box. */
  const pasteText = (pasted: string) =>
    run(async () => {
      if (!doc) return;
      const text = pasted.replace(/\r\n?/g, "\n").trim();
      if (!text) return;
      const page = doc.pages[current];
      // Sized to hold the text at roughly half an em per character.
      const width = Math.min(300, page.width - 72);
      const perLine = Math.max(1, Math.floor(width / (FREE_TEXT_SIZE * 0.5)));
      const lines = text.split("\n").reduce((n, line) => n + Math.max(1, Math.ceil(line.length / perLine)), 0);
      const height = Math.min(lines * FREE_TEXT_SIZE * 1.3 + 8, page.height - 72);
      const rect: Rect = [36, 36, 36 + width, 36 + height];
      applyInfo(
        await engine.call("addAnnotation", current, {
          type: "FreeText",
          rect,
          text,
          color: colors.draw,
          fontSize: FREE_TEXT_SIZE,
        }),
        { select: [...selection] },
      );
      setTool("select");
    });

  /** What the Delete button would remove: the selected annotation, else the pages. */
  const deleteTarget = selectedAnnot
    ? "annotation"
    : doc && pageCount > targets.length
      ? targets.length === 1
        ? `page ${targets[0] + 1}`
        : `${targets.length} pages`
      : null;

  /** Delete the selected annotation, or else the pages, once the user agrees. */
  const confirmDelete = () =>
    run(async () => {
      if (!deleteTarget) return;
      const choice = await dialogs.choose({
        title: `Delete ${deleteTarget}`,
        message: `Delete ${selectedAnnot ? "the selected annotation" : deleteTarget}?`,
        buttons: [
          { id: "delete", label: "Delete", kind: "destructive" },
          { id: "cancel", label: "Cancel" },
        ],
      });
      if (choice !== "delete") return;
      await (selectedAnnot ? deleteAnnotation() : remove());
    });

  /** Run an edit that leaves the page list and the selected annotation alone. */
  const editInPlace = (task: () => Promise<DocInfo>) =>
    run(async () => applyInfo(await task(), { select: [...selection], keepAnnotation: true }));

  const resizeAnnotation = (page: number, id: number, sx: number, sy: number) =>
    editInPlace(() => engine.call("resizeAnnotation", page, id, sx, sy));
  const setField = (page: number, id: number, value: string) =>
    editInPlace(() => engine.call("setFieldValue", page, id, value));
  const toggleField = (page: number, id: number) =>
    editInPlace(() => engine.call("toggleField", page, id));
  const replaceText = (page: number, line: TextLine | TextParagraph, parts: TextPart[]) =>
    editInPlace(async () => {
      // When no font in hand has some character, look for an installed font
      // that does, hand it to the engine and try again.
      const tried: string[] = [];
      for (;;) {
        try {
          return isParagraph(line)
            ? await engine.call("replaceParagraph", page, line, parts)
            : await engine.call("replaceTextLine", page, line, parts);
        } catch (err) {
          const message = (err as Error).message;
          if (!message.startsWith(MISSING_GLYPHS)) throw err;
          const chars = message.slice(MISSING_GLYPHS.length);
          const font = await findSystemFont(chars, tried);
          if (!font) {
            throw new Error(
              isDesktop
                ? `No installed font could be found for: ${chars}`
                : `These characters need a system font, which only the desktop app can use: ${chars}`,
            );
          }
          tried.push(font.file);
          await engine.call("addFallbackFont", font.file, font.bytes, font.index);
        }
      }
    });

  /** Place a check mark, cross or the chosen signature, centered on a point. */
  const place = (page: number, [x, y]: Point) => {
    if (tool === "check" || tool === "cross") {
      const strokes = MARKS[tool].map((s) =>
        s.map(([u, v]): Point => [x + (u - 0.5) * MARK_SIZE, y + (v - 0.5) * MARK_SIZE]),
      );
      return annotate(page, { type: "Ink", strokes, color: colors.draw, width: 2 });
    }
    if (tool !== "sign" || !signature || !doc) return;
    const width = Math.min(SIGNATURE_WIDTH, doc.pages[page].width * 0.6);
    const scale = width / signature.width;
    const [left, top] = [x - width / 2, y - (signature.height * scale) / 2];
    if (signature.kind === "ink") {
      const strokes = signature.strokes.map((s) =>
        s.map(([u, v]): Point => [left + u * scale, top + v * scale]),
      );
      return annotate(page, { type: "Ink", strokes, color: BLACK, width: 1.5 });
    }
    return annotate(page, {
      type: "Stamp",
      rect: [left, top, left + width, top + signature.height * scale],
      image: dataUrlBytes(signature.dataUrl),
    });
  };

  const flatten = () =>
    run(async () => {
      const choice = await dialogs.choose({
        title: "Flatten document",
        message:
          "Make every annotation and form field a permanent part of its page? They can no longer be edited afterwards.",
        buttons: [
          { id: "flatten", label: "Flatten", kind: "destructive" },
          { id: "cancel", label: "Cancel" },
        ],
      });
      if (choice === "flatten") applyInfo(await engine.call("flatten"));
    });

  /** Recolor the selected annotation, or set the color for the current tool. */
  const pickColor = (rgb: Rgb) =>
    run(async () => {
      if (tool !== "select") return setColors((c) => ({ ...c, [colorGroup]: rgb }));
      if (!selectedAnnot) return;
      const { page, info } = selectedAnnot;
      const result = await engine.call("updateAnnotation", page, info.id, { color: rgb });
      applyInfo(result, { select: [...selection], keepAnnotation: true });
      setSelectedAnnot({ page, info: { ...info, color: rgb } });
    });

  // ---- Thumbnail selection and drag-and-drop -------------------------------

  const goToPage = (index: number) => {
    if (!viewer || !layout.length) return;
    const target = Math.min(layout.length - 1, Math.max(0, index));
    viewer.scrollTop = layout[target].top - PAGE_GAP / 2;
    setCurrent(target);
  };

  const onThumbClick = (index: number, e: React.MouseEvent) => {
    if (e.shiftKey) {
      const from = Math.min(rangeAnchor.current, index);
      setSelection(new Set(range(from, Math.abs(rangeAnchor.current - index) + 1)));
    } else if (e.ctrlKey || e.metaKey) {
      // Start from the page being viewed so Ctrl+click adds to it.
      const next = new Set(selection.size ? selection : [current]);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      setSelection(next);
      rangeAnchor.current = index;
    } else {
      setSelection(new Set());
      rangeAnchor.current = index;
      goToPage(index);
    }
  };

  /** The gap between thumbnails nearest to a pointer position. */
  const slotAt = (clientY: number) =>
    thumbs ? gapAt(thumbLayout, clientY - thumbs.getBoundingClientRect().top + thumbs.scrollTop) : 0;

  const onThumbsDragOver = (e: React.DragEvent) => {
    const fromFile = e.dataTransfer.types.includes("Files");
    if (!dragging.current && !fromFile) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = dragging.current ? "move" : "copy";
    setDropSlot(slotAt(e.clientY));
  };

  const onThumbsDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const slot = slotAt(e.clientY);
    const pages = dragging.current;
    dragging.current = null;
    setDropSlot(null);
    if (pages) await move(pages, slot);
    else if (e.dataTransfer.files[0]) await insertFile(readFile(e.dataTransfer.files[0]), slot);
  };

  /** A file dropped anywhere outside the thumbnail panel opens it. */
  const onAppDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    const file = e.dataTransfer.files[0];
    if (file && (await confirmDiscard())) await load(readFile(file));
  };

  // ---- Zoom and scrolling ------------------------------------------------

  const changeZoom = (next: number | ((z: number) => number)) => {
    if (viewer && layout.length) {
      const page = pageAt(viewer.scrollTop);
      zoomAnchor.current = {
        page,
        fraction: (viewer.scrollTop - layout[page].top) / layout[page].height,
      };
    }
    setZoom((z) => clampZoom(typeof next === "function" ? next(z) : next));
  };
  const zoomIn = () => changeZoom((z) => ZOOM_STEPS.find((s) => s > z + 0.001) ?? MAX_ZOOM);
  const zoomOut = () => changeZoom((z) => ZOOM_STEPS.findLast((s) => s < z - 0.001) ?? MIN_ZOOM);
  const fitWidth = () => {
    const page = doc?.pages[current];
    if (viewer && page) changeZoom((viewer.clientWidth - PAGE_GAP * 2) / (page.width * PT_TO_CSS));
  };

  useLayoutEffect(() => {
    if (!viewer) return;
    // Keep the same part of the same page at the top of the view across zooms.
    const anchor = zoomAnchor.current;
    zoomAnchor.current = null;
    if (anchor && layout[anchor.page]) {
      viewer.scrollTop = layout[anchor.page].top + anchor.fraction * layout[anchor.page].height;
    }
    const target = pendingScroll.current;
    pendingScroll.current = null;
    if (target !== null) goToPage(target);
  }, [layout]); // eslint-disable-line react-hooks/exhaustive-deps

  const onScroll = () => {
    if (viewer) setCurrent(pageAt(viewer.scrollTop + viewer.clientHeight / 2));
  };

  useEffect(() => setPageInput(String(current + 1)), [current]);

  // Keep the current page's thumbnail in view.
  useEffect(() => {
    const slot = thumbLayout[current];
    if (!thumbs || !slot) return;
    if (slot.top < thumbs.scrollTop) thumbs.scrollTop = slot.top - THUMB_MARGIN;
    else if (slot.top + slot.height > thumbs.scrollTop + thumbs.clientHeight) {
      thumbs.scrollTop = slot.top + slot.height + THUMB_MARGIN - thumbs.clientHeight;
    }
  }, [thumbs, current]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- Global input ------------------------------------------------------

  const onKey = (e: KeyboardEvent) => {
    const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
    const inThumbs = !!thumbs && e.target instanceof Node && thumbs.contains(e.target);
    if (e.key === "Escape") {
      // Esc inside a pop-up or dialog only closes it.
      if (e.target instanceof Element && e.target.closest("[popover], dialog")) return;
      setSelection(new Set());
      setSelectedAnnot(null);
      setTextSelection(null);
      return setTool("select");
    }
    if ((e.key === "Delete" || e.key === "Backspace") && selectedAnnot && !typing && !inThumbs) {
      e.preventDefault();
      return void deleteAnnotation();
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c" && textSelection && !typing) {
      e.preventDefault();
      return void copy();
    }
    if (e.key === "Delete" && inThumbs && pageCount > targets.length) {
      e.preventDefault();
      return void remove();
    }
    if (!(e.ctrlKey || e.metaKey)) return;
    const actions: Record<string, (() => void) | false> = {
      o: open,
      s: () => save(e.shiftKey),
      "=": zoomIn,
      "+": zoomIn,
      "-": zoomOut,
      "0": () => changeZoom(1),
      z: !typing && (e.shiftKey ? redo : undo),
      y: !typing && redo,
      a: inThumbs && (() => setSelection(new Set(range(0, pageCount)))),
    };
    const action = actions[e.key.toLowerCase()];
    if (!action) return;
    e.preventDefault();
    action();
  };

  const onWheel = (e: WheelEvent) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    changeZoom((z) => z * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
  };

  // The listeners below are attached once but always call the latest handlers.
  /** Ctrl+V anywhere but in a text field: text becomes a text box, a picture a stamp. */
  const onPaste = (e: ClipboardEvent) => {
    const target = e.target;
    const typing =
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      (target instanceof HTMLElement && target.isContentEditable);
    if (!doc || typing || !e.clipboardData) return;
    // Text wins when the clipboard offers both, as for cells copied from a spreadsheet.
    const text = e.clipboardData.getData("text/plain");
    const picture = [...e.clipboardData.files].find((f) => f.type.startsWith("image/"));
    if (!text.trim() && !picture) return;
    e.preventDefault();
    void (text.trim() ? pasteText(text) : pasteImage(picture!));
  };

  const handlers = useRef({ onKey, onPaste, onWheel, load, confirmDiscard });
  handlers.current = { onKey, onPaste, onWheel, load, confirmDiscard };

  useEffect(() => {
    const key = (e: KeyboardEvent) => handlers.current.onKey(e);
    const paste = (e: ClipboardEvent) => handlers.current.onPaste(e);
    window.addEventListener("keydown", key);
    window.addEventListener("paste", paste);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("paste", paste);
    };
  }, []);

  useEffect(() => {
    if (!viewer) return;
    const wheel = (e: WheelEvent) => handlers.current.onWheel(e);
    viewer.addEventListener("wheel", wheel, { passive: false });
    return () => viewer.removeEventListener("wheel", wheel);
  }, [viewer]);

  useEffect(() => {
    document.title = doc ? `${unsaved ? "• " : ""}${doc.name} – PDF Editor` : "PDF Editor";
    // In a browser tab only the browser's own leave-page prompt can stop a
    // close. The desktop window uses the in-app dialog instead (see below).
    if (!unsaved || isDesktop) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [doc, unsaved]);

  useEffect(() => guardWindowClose(() => handlers.current.confirmDiscard()), []);

  // Development aid: ?open=/dev/sample.pdf loads a file served by the dev server.
  useEffect(() => {
    // And for the browser tests, which cannot work a file picker: open a file handle directly.
    if (import.meta.env.DEV) {
      (window as unknown as { __openHandle?: unknown }).__openHandle = async (handle: FileSystemFileHandle) =>
        handlers.current.load(readFile(await handle.getFile(), handle));
    }
    const url = import.meta.env.DEV && new URLSearchParams(location.search).get("open");
    if (!url) return;
    fetch(url)
      .then(async (res) => {
        if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
        return handlers.current.load({ name: url.split("/").pop() || "document.pdf", data: await res.blob() });
      })
      .catch((err) => setError(`Could not load ${url}: ${err.message}`));
  }, []);

  const [pageDialog, setPageDialog] = useState<"insert" | "extract" | null>(null);

  // The thumbnail panel can be dragged wider or narrower; its width is remembered.
  const thumbPanel = useResizable({
    defaultSize: 168,
    minSize: 120,
    maxSize: 360,
    autoSaveId: "pdf-editor.thumbs",
  });

  // Thumbnails fill the panel, less its padding.
  const thumbWidth = Math.max(thumbPanel.size - 48, 60);

  /** Where each thumbnail sits in its panel. */
  const thumbLayout = useMemo(() => {
    let top = THUMB_MARGIN;
    return (doc?.pages ?? []).map((page) => {
      const height = Math.round((page.height * thumbWidth) / page.width) + THUMB_EXTRA;
      const entry = { top, height };
      top += height + THUMB_GAP;
      return entry;
    });
  }, [doc?.pages, thumbWidth]);
  const lastThumb = thumbLayout[thumbLayout.length - 1];
  const [firstThumb, lastShownThumb] = useVisibleRange(thumbs, thumbLayout);

  const pagesLabel = targets.length === 1 ? "page" : `${targets.length} pages`;

  return (
    <div className="app" onDragOver={(e) => e.preventDefault()} onDrop={onAppDrop}>
      {dialogs.element}
      {pageDialog === "insert" && doc && (
        <InsertDialog
          pageCount={pageCount}
          initialPage={targets[targets.length - 1]}
          onDone={(at) => {
            setPageDialog(null);
            if (at !== null) void insertAt(at);
          }}
        />
      )}
      {pageDialog === "extract" && doc && (
        <ExtractDialog
          pageCount={pageCount}
          initialPages={targets}
          onDone={(pages) => {
            setPageDialog(null);
            if (pages) void extract(pages);
          }}
        />
      )}
      {signing && (
        <SignatureDialog
          initial={signature ?? loadSignature()}
          onDone={(chosen, remember) => {
            setSigning(false);
            if (!chosen) return;
            storeSignature(remember ? chosen : null);
            setSignature(chosen);
            setTool("sign");
          }}
        />
      )}
      <AppShell
        variant="section"
        contentPadding={0}
        mobileNav={false}
        banner={
          error ? <Banner status="error" title={error} isDismissable onDismiss={() => setError(null)} /> : undefined
        }
        topNav={
          <div className="bars">
      <Toolbar
        label="Document"
        size="sm"
        dividers={["bottom"]}
        className="bar"
        startContent={
          <>
            <DropdownMenu
              button={{ label: "File", variant: "ghost" }}
              hasChevron={false}
              menuWidth={240}
              items={[
                { label: "Open…", endContent: key("Ctrl+O"), onClick: () => void open() },
                { label: "Save", endContent: key("Ctrl+S"), isDisabled: !doc || busy, onClick: () => void save() },
                {
                  label: "Save as…",
                  endContent: key("Ctrl+Shift+S"),
                  isDisabled: !doc || busy,
                  onClick: () => void save(true),
                },
                {
                  label: "Save optimized",
                  description: "Rewrite the file as small as it can be",
                  isDisabled: !doc || busy,
                  onClick: () => void save(false, true),
                },
                { type: "divider" },
                {
                  label: "Insert pages…",
                  description: "From another PDF",
                  isDisabled: !doc || busy,
                  onClick: () => setPageDialog("insert"),
                },
                {
                  label: "Extract pages…",
                  description: "Save as a new PDF",
                  isDisabled: !doc || busy,
                  onClick: () => setPageDialog("extract"),
                },
              ]}
            />
            <DropdownMenu
              button={{ label: "Edit", variant: "ghost" }}
              hasChevron={false}
              menuWidth={240}
              items={[
                { label: "Undo", endContent: key("Ctrl+Z"), isDisabled: !doc?.canUndo, onClick: () => void undo() },
                { label: "Redo", endContent: key("Ctrl+Y"), isDisabled: !doc?.canRedo, onClick: () => void redo() },
                { type: "divider" },
                { label: "Copy", endContent: key("Ctrl+C"), isDisabled: !textSelection, onClick: () => void copy() },
                {
                  label: "Paste",
                  endContent: key("Ctrl+V"),
                  isDisabled: !doc,
                  onClick: () => void paste(),
                },
                { type: "divider" },
                {
                  label: deleteTarget ? `Delete ${deleteTarget}…` : "Delete…",
                  endContent: key("Del"),
                  variant: "destructive",
                  isDisabled: !deleteTarget,
                  onClick: () => void confirmDelete(),
                },
              ]}
            />
            <Divider orientation="vertical" variant="strong" />
            <Button variant="ghost" label="Zoom out" tooltip="Zoom out (Ctrl+-)" isDisabled={!doc} onClick={zoomOut}>
              −
            </Button>
            <span className="zoom-label">{Math.round(zoom * 100)}%</span>
            <Button variant="ghost" label="Zoom in" tooltip="Zoom in (Ctrl+=)" isDisabled={!doc} onClick={zoomIn}>
              +
            </Button>
            <Button variant="ghost" label="Fit width" isDisabled={!doc} onClick={fitWidth} />
            <Divider orientation="vertical" variant="strong" />
            <form
              className="page-nav"
              onSubmit={(e) => {
                e.preventDefault();
                const n = parseInt(pageInput, 10);
                if (Number.isFinite(n)) goToPage(n - 1);
                else setPageInput(String(current + 1));
              }}
            >
              <input
                aria-label="Page number"
                value={doc ? pageInput : ""}
                disabled={!doc}
                onChange={(e) => setPageInput(e.target.value)}
                onBlur={() => setPageInput(String(current + 1))}
              />
              <span>/ {pageCount}</span>
            </form>
            <Divider orientation="vertical" variant="strong" />
            <Button
              variant="ghost"
              label="Rotate left"
              tooltip={`Rotate ${pagesLabel} left`}
              isDisabled={!doc}
              onClick={() => rotate(-90)}
            />
            <Button
              variant="ghost"
              label="Rotate right"
              tooltip={`Rotate ${pagesLabel} right`}
              isDisabled={!doc}
              onClick={() => rotate(90)}
            />
            {/* Status text takes only leftover space, so it never reflows the buttons. */}
            <span className="status">
              {textSelection && <span className="selection-count">Ctrl+C to copy · </span>}
              {selection.size > 0 && <span className="selection-count">{selection.size} selected · </span>}
              {doc && `${doc.name}${unsaved ? " (unsaved)" : ""}`}
            </span>
          </>
        }
      />
          </div>
        }
        sideNav={
          doc ? (
            <div className="side" style={{ width: RAIL_WIDTH + (thumbPanel.isCollapsed ? 0 : thumbPanel.size) }}>
              <ToolRail
                tool={tool}
                onPickTool={(id) => {
                  if (id !== "select") setSelectedAnnot(null);
                  // Signing starts with choosing the signature to place.
                  if (id === "sign") setSigning(true);
                  else setTool(id);
                }}
                palette={PALETTE}
                color={activeColor}
                canPickColor={tool !== "select" || !!selectedAnnot}
                onPickColor={pickColor}
                strokeWidths={STROKE_WIDTHS}
                strokeWidth={strokeWidth}
                onStrokeWidth={setStrokeWidth}
                deleteTarget={deleteTarget}
                onDelete={confirmDelete}
                onFlatten={flatten}
              />
          <aside
            className="thumbs"
            ref={setThumbs}
            onDragOver={onThumbsDragOver}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropSlot(null);
            }}
            onDrop={onThumbsDrop}
          >
            <div className="thumb-list" style={{ height: lastThumb ? lastThumb.top + lastThumb.height + THUMB_MARGIN : 0 }}>
            {range(firstThumb, lastShownThumb - firstThumb + 1).map((i) => {
              const page = doc.pages[i];
              return (
              <button
                key={i}
                style={{ top: thumbLayout[i].top }}
                className={[
                  "thumb",
                  i === current && "current",
                  selection.has(i) && "selected",
                  dropSlot === i && "drop-before",
                  dropSlot === pageCount && i === pageCount - 1 && "drop-after",
                ]
                  .filter(Boolean)
                  .join(" ")}
                aria-pressed={selection.has(i)}
                draggable
                onClick={(e) => onThumbClick(i, e)}
                onDragStart={(e) => {
                  dragging.current = selection.has(i) ? sorted(selection) : [i];
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", `Page ${i + 1}`);
                }}
                onDragEnd={() => {
                  dragging.current = null;
                  setDropSlot(null);
                }}
              >
                <PageCanvas
                  engine={engine}
                  index={i}
                  page={page}
                  cssScale={thumbWidth / page.width}
                  revision={doc.revision}
                  root={thumbs}
                />
                <span>{i + 1}</span>
              </button>
              );
            })}
            </div>
          </aside>
              <ResizeHandle resizable={thumbPanel} direction="horizontal" hasDivider label="Resize the page panel" />
            </div>
          ) : undefined
        }
      >
        <div className="viewer" ref={setViewer} onScroll={onScroll}>
          {doc ? (
            <div className="pages" style={{ height: viewerSize.height, minWidth: viewerSize.width }}>
            {range(firstPage, lastPage - firstPage + 1).map((i) => {
              const page = doc.pages[i];
              return (
              <div className="page-slot" key={i} style={{ top: layout[i].top }}>
              <PageCanvas
                engine={engine}
                index={i}
                page={page}
                cssScale={cssScale}
                revision={doc.revision}
                root={viewer}
                overlay={(visible) => (
                  <AnnotationLayer
                    engine={engine}
                    index={i}
                    page={page}
                    cssScale={cssScale}
                    revision={doc.revision}
                    visible={visible}
                    tool={tool}
                    color={colors[colorGroup]}
                    strokeWidth={strokeWidth}
                    selectedId={selectedAnnot?.page === i ? selectedAnnot.info.id : null}
                    textSelection={textSelection?.page === i ? textSelection.quads : null}
                    onSelect={(info) => setSelectedAnnot(info && { page: i, info })}
                    onTextSelection={(s) => setTextSelection(s && { page: i, ...s })}
                    onCreate={(spec) => annotate(i, spec)}
                    onMove={(id, dx, dy) => moveAnnotation(i, id, dx, dy)}
                    onEditText={(id, text) => editAnnotationText(i, id, text)}
                    onPlace={(at) => place(i, at)}
                    onResize={(id, sx, sy) => resizeAnnotation(i, id, sx, sy)}
                    onSetField={(id, value) => setField(i, id, value)}
                    onToggleField={(id) => toggleField(i, id)}
                    onReplaceText={(line, parts) => replaceText(i, line, parts)}
                  />
                )}
              />
              </div>
              );
            })}
            </div>
          ) : (
            <div className="empty">
              <EmptyState
                title={busy ? "Opening…" : "No document open"}
                description={busy ? undefined : "Open a PDF, or drop one here."}
                actions={busy ? undefined : <Button variant="primary" label="Open PDF" onClick={open} />}
              />
            </div>
          )}
        </div>
      </AppShell>
    </div>
  );
}
