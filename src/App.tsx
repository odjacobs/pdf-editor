import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnnotationLayer,
  isParagraph, cssColor, type Tool } from "./components/AnnotationLayer";
import { useDialogs, type Dialogs } from "./components/Dialog";
import { PageCanvas } from "./components/PageCanvas";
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
  type Rgb,
  type TextLine,
  type TextParagraph,
  type TextPart,
} from "./engine/types";
import { findSystemFont, guardWindowClose, isDesktop } from "./platform/desktop";
import {
  chooseSaveTarget,
  ensureWritable,
  pickPdf,
  readFile,
  writePdf,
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
const THUMB_WIDTH = 120;
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 8;
const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.25, 1.5, 2, 3, 4, 6, 8];

const TOOLS: { id: Tool; label: string; hint: string }[] = [
  { id: "select", label: "Select", hint: "Select text and annotations" },
  { id: "highlight", label: "Highlight", hint: "Drag over text to highlight it" },
  { id: "underline", label: "Underline", hint: "Drag over text to underline it" },
  { id: "strikeout", label: "Strikeout", hint: "Drag over text to strike it out" },
  { id: "ink", label: "Draw", hint: "Draw freehand" },
  { id: "rect", label: "Rectangle", hint: "Drag out a rectangle" },
  { id: "ellipse", label: "Ellipse", hint: "Drag out an ellipse" },
  { id: "line", label: "Line", hint: "Drag out a line" },
  { id: "arrow", label: "Arrow", hint: "Drag out an arrow" },
  { id: "textbox", label: "Text box", hint: "Click or drag, then type" },
  { id: "note", label: "Note", hint: "Click to place a sticky note" },
  { id: "tick", label: "Tick", hint: "Click to place a tick, for forms without real fields" },
  { id: "cross", label: "Cross", hint: "Click to place a cross" },
  { id: "sign", label: "Sign", hint: "Draw or choose a signature, then click to place it" },
  { id: "edittext", label: "Edit line", hint: "Click a line of the page's own text to change it; nothing else moves" },
  { id: "editpara", label: "Edit paragraph", hint: "Click a paragraph to rewrite it; the text is re-wrapped to fit" },
];
/** Tools that stay active after use, because they are usually used repeatedly. */
const STICKY_TOOLS: Tool[] = ["highlight", "underline", "strikeout", "ink", "tick", "cross"];
const MARKUP_TOOLS: Tool[] = ["highlight", "underline", "strikeout"];

const PALETTE: { name: string; rgb: Rgb }[] = [
  { name: "Yellow", rgb: [1, 0.9, 0] },
  { name: "Green", rgb: [0.3, 0.85, 0.3] },
  { name: "Blue", rgb: [0.2, 0.5, 1] },
  { name: "Red", rgb: [0.9, 0.1, 0.1] },
  { name: "Orange", rgb: [1, 0.55, 0] },
  { name: "Black", rgb: [0, 0, 0] },
];
const STROKE_WIDTHS = [1, 2, 4, 8];
/** Shapes for the tick and cross tools, in a unit square. */
const MARKS: Record<"tick" | "cross", Point[][]> = {
  tick: [[[0, 0.55], [0.35, 1], [1, 0]]],
  cross: [[[0, 0], [1, 1]], [[1, 0], [0, 1]]],
};
const MARK_SIZE = 12;
/** Width a signature is placed at, in points; it can be resized afterwards. */
const SIGNATURE_WIDTH = 150;
const BLACK: Rgb = [0, 0, 0];

const dataUrlBytes = (dataUrl: string) =>
  Uint8Array.from(atob(dataUrl.slice(dataUrl.indexOf(",") + 1)), (c) => c.charCodeAt(0));

const sameColor = (a: Rgb | null, b: Rgb) => !!a && a.every((v, i) => Math.abs(v - b[i]) < 0.02);

interface OpenDoc {
  name: string;
  handle?: FileSystemFileHandle;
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
  /** Text markup and drawn annotations each remember their own colour. */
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

  const pageAt = (offset: number) => {
    let index = 0;
    for (let i = 0; i < layout.length && layout[i].top <= offset; i++) index = i;
    return index;
  };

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
        engine.call("open", file.bytes, password),
      );
      if (!info) return;
      setDoc({
        name: file.name,
        handle: file.handle,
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
  const save = async (saveAs = false): Promise<boolean> => {
    let written = false;
    const ok = await run(async () => {
      if (!doc) return;
      // Settle where the file goes first: the pickers and permission prompt
      // must come straight from the click, and saving clears undo history, so
      // a cancelled dialog should cost nothing.
      let target: SaveTarget | null;
      if (doc.handle && !saveAs) {
        if (!(await ensureWritable(doc.handle))) return;
        target = doc.handle;
      } else {
        target = await chooseSaveTarget(doc.name);
      }
      if (!target) return;
      const name = target === "download" ? doc.name : target.name;
      const { bytes, info } = await engine.call("save");
      applyInfo(info, { select: [...selection] });
      try {
        await writePdf(bytes, name, target);
      } catch (err) {
        setDoc((d) => d && { ...d, unwritten: true });
        throw new Error(`Could not write ${name}: ${(err as Error).message}`);
      }
      setDoc(
        (d) =>
          d && { ...d, name, handle: target === "download" ? d.handle : target, unwritten: false },
      );
      written = true;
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
      const info = await withPassword(dialogs, file.name, (password) =>
        engine.call("insertPdf", file.bytes, at, password),
      );
      if (!info) return;
      const added = info.pages.length - pageCount;
      applyInfo(info, { select: added > 1 ? range(at, added) : [], scrollTo: at });
    }, true);

  const insert = () =>
    run(async () => {
      const file = await pickPdf();
      if (file) await insertFile(file, targets[targets.length - 1] + 1);
    });

  const extract = () =>
    run(async () => {
      if (!doc) return;
      const base = doc.name.replace(/\.pdf$/i, "");
      const suffix = targets.length === 1 ? `page-${targets[0] + 1}` : "extract";
      const target = await chooseSaveTarget(`${base}-${suffix}.pdf`);
      if (!target) return;
      const bytes = await engine.call("extractPages", targets);
      await writePdf(bytes, target === "download" ? `${base}-${suffix}.pdf` : target.name, target);
    }, true);

  // ---- Annotations --------------------------------------------------------

  const colorGroup = MARKUP_TOOLS.includes(tool) ? "markup" : "draw";
  /** The colour the swatches show as active. */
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

  /** Place a tick, cross or the chosen signature, centred on a point. */
  const place = (page: number, [x, y]: Point) => {
    if (tool === "tick" || tool === "cross") {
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
          "Make every annotation and form field a permanent part of its page? They can no longer be edited afterwards. You can undo this until you save.",
        buttons: [
          { id: "flatten", label: "Flatten", kind: "primary" },
          { id: "cancel", label: "Cancel" },
        ],
      });
      if (choice === "flatten") applyInfo(await engine.call("flatten"));
    });

  /** Recolour the selected annotation, or set the colour for the current tool. */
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
  const slotAt = (clientY: number) => {
    const items = thumbs?.querySelectorAll<HTMLElement>(".thumb") ?? [];
    for (let i = 0; i < items.length; i++) {
      const rect = items[i].getBoundingClientRect();
      if (clientY < rect.top + rect.height / 2) return i;
    }
    return items.length;
  };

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
    else if (e.dataTransfer.files[0]) await insertFile(await readFile(e.dataTransfer.files[0]), slot);
  };

  /** A file dropped anywhere outside the thumbnail panel opens it. */
  const onAppDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    const file = e.dataTransfer.files[0];
    if (file && (await confirmDiscard())) await load(await readFile(file));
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

  useEffect(() => {
    thumbs?.querySelector(".thumb.current")?.scrollIntoView({ block: "nearest" });
  }, [thumbs, current]);

  // ---- Global input ------------------------------------------------------

  const onKey = (e: KeyboardEvent) => {
    const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
    const inThumbs = !!thumbs && e.target instanceof Node && thumbs.contains(e.target);
    if (e.key === "Escape") {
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
      return void run(() => navigator.clipboard.writeText(textSelection.text));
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
  const handlers = useRef({ onKey, onWheel, load, confirmDiscard });
  handlers.current = { onKey, onWheel, load, confirmDiscard };

  useEffect(() => {
    const key = (e: KeyboardEvent) => handlers.current.onKey(e);
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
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
    const url = import.meta.env.DEV && new URLSearchParams(location.search).get("open");
    if (!url) return;
    fetch(url)
      .then(async (res) => {
        if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
        const bytes = new Uint8Array(await res.arrayBuffer());
        return handlers.current.load({ name: url.split("/").pop() || "document.pdf", bytes });
      })
      .catch((err) => setError(`Could not load ${url}: ${err.message}`));
  }, []);

  const pagesLabel = targets.length === 1 ? "page" : `${targets.length} pages`;

  return (
    <div className="app" onDragOver={(e) => e.preventDefault()} onDrop={onAppDrop}>
      <header className="toolbar">
        <button onClick={open} title="Open (Ctrl+O)">Open</button>
        <button onClick={() => save()} disabled={!doc || busy} title="Save (Ctrl+S)">Save</button>
        <button onClick={() => save(true)} disabled={!doc || busy} title="Save as (Ctrl+Shift+S)">
          Save as
        </button>
        <span className="separator" />
        <button onClick={undo} disabled={!doc?.canUndo} title="Undo (Ctrl+Z)">Undo</button>
        <button onClick={redo} disabled={!doc?.canRedo} title="Redo (Ctrl+Y)">Redo</button>
        <span className="separator" />
        <button onClick={zoomOut} disabled={!doc} title="Zoom out (Ctrl+-)">−</button>
        <span className="zoom-label">{Math.round(zoom * 100)}%</span>
        <button onClick={zoomIn} disabled={!doc} title="Zoom in (Ctrl+=)">+</button>
        <button onClick={fitWidth} disabled={!doc}>Fit width</button>
        <span className="separator" />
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
        <span className="separator" />
        <button onClick={() => rotate(-90)} disabled={!doc} title={`Rotate ${pagesLabel} left`}>
          ⟲ Rotate
        </button>
        <button onClick={() => rotate(90)} disabled={!doc} title={`Rotate ${pagesLabel} right`}>
          ⟳ Rotate
        </button>
        <button
          onClick={remove}
          disabled={!doc || pageCount <= targets.length}
          title={`Delete ${pagesLabel} (Delete key in the thumbnail panel)`}
        >
          Delete
        </button>
        <button
          onClick={insert}
          disabled={!doc || busy}
          title={`Insert pages from another PDF after page ${targets[targets.length - 1] + 1}`}
        >
          Insert…
        </button>
        <button onClick={extract} disabled={!doc || busy} title={`Save ${pagesLabel} as a new PDF`}>
          Extract…
        </button>
        {/* Status text takes only leftover space, so it never reflows the buttons. */}
        <span className="status">
          {selection.size > 0 && <span className="selection-count">{selection.size} selected · </span>}
          {doc && `${doc.name}${unsaved ? " (unsaved)" : ""}`}
        </span>
      </header>

      {doc && (
        <div className="toolbar annotbar" role="toolbar" aria-label="Annotation tools">
          {TOOLS.map((t) => (
            <button
              key={t.id}
              className={tool === t.id ? "active" : undefined}
              aria-pressed={tool === t.id}
              title={t.hint}
              onClick={() => {
                if (t.id !== "select") setSelectedAnnot(null);
                // Signing starts with choosing the signature to place.
                if (t.id === "sign") setSigning(true);
                else setTool(t.id);
              }}
            >
              {t.label}
            </button>
          ))}
          <span className="separator" />
          {/* Kept together so wrapping never splits the palette across rows. */}
          <span className="group">
          {PALETTE.map((c) => (
            <button
              key={c.name}
              className={`swatch${sameColor(activeColor, c.rgb) ? " active" : ""}`}
              style={{ background: cssColor(c.rgb) }}
              title={c.name}
              aria-label={`${c.name} colour`}
              aria-pressed={sameColor(activeColor, c.rgb)}
              disabled={tool === "select" && !selectedAnnot}
              onClick={() => pickColor(c.rgb)}
            />
          ))}
          </span>
          <label className="stroke-width" title="Line thickness for drawing tools">
            Width
            <select value={strokeWidth} onChange={(e) => setStrokeWidth(Number(e.target.value))}>
              {STROKE_WIDTHS.map((w) => (
                <option key={w} value={w}>
                  {w} pt
                </option>
              ))}
            </select>
          </label>
          <span className="separator" />
          {/* Always present, so selecting an annotation never reflows the toolbar. */}
          <button
            onClick={deleteAnnotation}
            disabled={!selectedAnnot}
            title="Delete the selected annotation (Delete)"
          >
            Delete annotation
          </button>
          <button onClick={flatten} title="Make annotations and form fields permanent">
            Flatten…
          </button>
          <span className="status">
            {textSelection && <span className="selection-count">Ctrl+C to copy</span>}
          </span>
        </div>
      )}

      {error && (
        <div className="error" role="alert">
          {error}
          <button onClick={() => setError(null)}>Dismiss</button>
        </div>
      )}

      {dialogs.element}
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

      <div className="body">
        {doc && (
          <aside
            className="thumbs"
            ref={setThumbs}
            onDragOver={onThumbsDragOver}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropSlot(null);
            }}
            onDrop={onThumbsDrop}
          >
            {doc.pages.map((page, i) => (
              <button
                key={i}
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
                  cssScale={THUMB_WIDTH / page.width}
                  revision={doc.revision}
                  root={thumbs}
                />
                <span>{i + 1}</span>
              </button>
            ))}
          </aside>
        )}
        <main className="viewer" ref={setViewer} onScroll={onScroll}>
          {doc ? (
            doc.pages.map((page, i) => (
              <PageCanvas
                key={i}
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
            ))
          ) : (
            <div className="empty">
              <p>{busy ? "Opening…" : "Open a PDF, or drop one here."}</p>
              {!busy && <button onClick={open}>Open PDF</button>}
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
