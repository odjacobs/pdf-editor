import { useEffect, useRef, useState } from "react";
import { AnnotationLayer, type Tool } from "./components/AnnotationLayer";
import { AppShell } from "@astryxdesign/core/AppShell";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { ResizeHandle, useResizable } from "@astryxdesign/core/Resizable";
import { useDialogs } from "./components/Dialog";
import { ExtractDialog, InsertDialog } from "./components/PageDialogs";
import { ToolRail } from "./components/ToolRail";
import { PageCanvas } from "./components/PageCanvas";
import { FILE_DROPPED, Thumbnails } from "./components/Thumbnails";
import { TopBar } from "./components/TopBar";
import { PALETTE, STROKE_WIDTHS, useAnnotations } from "./app/useAnnotations";
import { useDocument } from "./app/useDocument";
import { range, usePageTools } from "./app/usePageTools";
import { useViewport } from "./app/useViewport";
import {
  SignatureDialog,
  loadSignature,
  storeSignature,
  type Signature,
} from "./components/SignatureDialog";
import { EngineClient } from "./engine/client";
import type { AnnotInfo, DocInfo, Quad } from "./engine/types";
import { guardWindowClose, isDesktop } from "./platform/desktop";
import { onFileDropped, openPath, readFile, saveNextTo, type OpenedFile } from "./platform/files";

// Kept across hot reloads in development, so that editing this file does not
// leave the UI talking to a fresh engine with no document open.
const engine: EngineClient = import.meta.hot
  ? (import.meta.hot.data.engine ??= new EngineClient())
  : new EngineClient();

/** Width of the strip of tool buttons, in CSS pixels. */
const RAIL_WIDTH = 48;

const sorted = (pages: Iterable<number>) => [...pages].sort((a, b) => a - b);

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
  const { cssScale, current, viewer, layout, scroll, firstPage, lastPage, goToPage, changeZoom, zoomIn, zoomOut } = view;
  /** Pages explicitly selected in the thumbnail panel (Ctrl/Shift+click). */
  const [selection, setSelection] = useState<ReadonlySet<number>>(new Set());
  const [tool, setTool] = useState<Tool>("select");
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

  // ---- Deleting -----------------------------------------------------------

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

  const { undo, redo, rotate, remove, move, insertFile, insertAt, extract } = usePageTools({
    engine,
    dialogs,
    doc,
    run,
    applyInfo,
    selection,
    targets,
  });

  const {
    colors,
    colorGroup,
    activeColor,
    strokeWidth,
    setStrokeWidth,
    pickColor,
    annotate,
    moveAnnotation,
    editAnnotationText,
    deleteAnnotation,
    resizeAnnotation,
    setField,
    toggleField,
    replaceText,
    place,
    flatten,
    copy,
    paste,
    pasteImage,
    pasteText,
  } = useAnnotations({
    engine,
    dialogs,
    doc,
    run,
    setError,
    applyInfo,
    current,
    selection,
    tool,
    setTool,
    selectedAnnot,
    setSelectedAnnot,
    textSelection,
    signature,
  });

  // ---- Dropped files ------------------------------------------------------

  /** A file dropped anywhere outside the thumbnail panel opens it. */
  const onAppDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    const file = e.dataTransfer.files[0];
    if (file && (await confirmDiscard())) await load(readFile(file));
  };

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

  /** A file dropped on the desktop app's window: onto the page panel adds its pages there, anywhere else opens it. */
  const onDropped = async (file: OpenedFile, at: { x: number; y: number }) => {
    const panel = doc && document.elementFromPoint(at.x, at.y)?.closest(".thumbs");
    if (panel) panel.dispatchEvent(new CustomEvent(FILE_DROPPED, { detail: { file, clientY: at.y } }));
    else if (await confirmDiscard()) await load(file);
  };

  const handlers = useRef({ onKey, onPaste, load, save, confirmDiscard, onDropped });
  handlers.current = { onKey, onPaste, load, save, confirmDiscard, onDropped };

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
  useEffect(() => onFileDropped((file, at) => void handlers.current.onDropped(file, at)), []);

  // Development aid: ?open=/dev/sample.pdf loads a file served by the dev server.
  useEffect(() => {
    // And for the browser tests, which cannot work a file picker: open a file handle directly.
    if (import.meta.env.DEV) {
      (window as unknown as { __openHandle?: unknown }).__openHandle = async (handle: FileSystemFileHandle) =>
        handlers.current.load(readFile(await handle.getFile(), handle));
      // The same for the desktop app, by path.
      (window as unknown as { __openPath?: unknown }).__openPath = async (path: string) =>
        handlers.current.load(await openPath(path));
      // And Save As to a path, in place of its dialog.
      (window as unknown as { __saveAs?: unknown }).__saveAs = async (path: string) => {
        await saveNextTo(path);
        return handlers.current.save(true);
      };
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
          <TopBar
            doc={doc}
            busy={busy}
            unsaved={unsaved}
            view={view}
            pageCount={pageCount}
            targets={targets}
            selection={selection}
            textSelection={textSelection}
            deleteTarget={deleteTarget}
            open={open}
            save={save}
            setPageDialog={setPageDialog}
            undo={undo}
            redo={redo}
            copy={copy}
            paste={paste}
            confirmDelete={confirmDelete}
            rotate={rotate}
          />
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
                onDropFile={insertFile}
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
