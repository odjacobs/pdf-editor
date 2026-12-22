import { useEffect, useRef, useState } from "react";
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
import { useDialogs } from "./components/Dialog";
import { ExtractDialog, InsertDialog } from "./components/PageDialogs";
import { ToolRail } from "./components/ToolRail";
import { PageCanvas } from "./components/PageCanvas";
import { Thumbnails } from "./components/Thumbnails";
import { useDocument, withPassword } from "./app/useDocument";
import { useViewport } from "./app/useViewport";
import {
  SignatureDialog,
  loadSignature,
  storeSignature,
  type Signature,
} from "./components/SignatureDialog";
import { EngineClient } from "./engine/client";
import {
  MISSING_GLYPHS,
  type AnnotInfo,
  type AnnotSpec,
  type DocInfo,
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
  openPath,
  pickPdf,
  readAll,
  readFile,
  writePdf,
  type OpenedFile,
} from "./platform/files";

// Kept across hot reloads in development, so that editing this file does not
// leave the UI talking to a fresh engine with no document open.
const engine: EngineClient = import.meta.hot
  ? (import.meta.hot.data.engine ??= new EngineClient())
  : new EngineClient();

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


const sorted = (pages: Iterable<number>) => [...pages].sort((a, b) => a - b);
const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);

export function App() {
  const dialogs = useDialogs();
  /** The open document, and opening and saving it. */
  const { doc, unsaved, error, setError, busy, run, applyDoc, load, open, save, confirmDiscard } = useDocument(engine, dialogs, {
    opened: () => {
      setSelection(new Set());
      setSelectedAnnot(null);
      setTextSelection(null);
      view.reset();
    },
    saved: (info) => applyInfo(info, { select: [...selection], keepAnnotation: true }),
  });
  /** Zoom, scrolling and which pages are on screen. */
  const view = useViewport(doc?.pages);
  const { zoom, cssScale, current, viewer, layout, scroll, firstPage, lastPage, goToPage, changeZoom, zoomIn, zoomOut, fitWidth } = view;
  /** Pages explicitly selected in the thumbnail panel (Ctrl/Shift+click). */
  const [selection, setSelection] = useState<ReadonlySet<number>>(new Set());
  const [pageInput, setPageInput] = useState("1");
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

  const pageCount = doc?.pages.length ?? 0;
  /** Pages the toolbar's page tools act on. */
  const targets = selection.size ? sorted(selection) : [current];

  /** Take on the document state the engine reports after an edit. */
  const applyInfo = (
    info: DocInfo,
    options: { select?: number[]; scrollTo?: number; keepAnnotation?: boolean } = {},
  ) => {
    applyDoc(info);
    setSelection(new Set(options.select));
    if (!options.keepAnnotation) setSelectedAnnot(null);
    setTextSelection(null);
    view.keepWithin(info.pages.length);
    if (options.scrollTo !== undefined) view.goToAfterLayout(options.scrollTo);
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
      const bytes = await readAll(file.data);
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

  // ---- Dropped files ------------------------------------------------------

  /** A file dropped anywhere outside the thumbnail panel opens it. */
  const onAppDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    const file = e.dataTransfer.files[0];
    if (file && (await confirmDiscard())) await load(readFile(file));
  };

  useEffect(() => setPageInput(String(current + 1)), [current]);

  // ---- Global input ------------------------------------------------------

  const onKey = (e: KeyboardEvent) => {
    const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
    const inThumbs = e.target instanceof Element && !!e.target.closest(".thumbs");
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

  const handlers = useRef({ onKey, onPaste, load, confirmDiscard });
  handlers.current = { onKey, onPaste, load, confirmDiscard };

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
      // The same for the desktop app, by path.
      (window as unknown as { __openPath?: unknown }).__openPath = async (path: string) =>
        handlers.current.load(await openPath(path));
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
              <Thumbnails
                engine={engine}
                pages={doc.pages}
                revision={doc.revision}
                width={thumbWidth}
                current={current}
                selection={selection}
                onSelect={setSelection}
                onGoTo={goToPage}
                onMove={move}
                onDropFile={(dropped, slot) => insertFile(readFile(dropped), slot)}
              />
              <ResizeHandle resizable={thumbPanel} direction="horizontal" hasDivider label="Resize the page panel" />
            </div>
          ) : undefined
        }
      >
        <div className="viewer" ref={view.setViewer}>
          {doc ? (
            <div className="pages" style={{ height: scroll.height, minWidth: view.width }}>
            {range(firstPage, lastPage - firstPage + 1).map((i) => {
              const page = doc.pages[i];
              return (
              <div className="page-slot" key={i} style={{ top: layout[i].top - scroll.shift }}>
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
