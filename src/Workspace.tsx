import { Fragment, useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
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
import { useViewport, type Fit, type PageLayout } from "./app/useViewport";
import {
  SignatureDialog,
  loadSignature,
  storeSignature,
  type Signature,
} from "./components/SignatureDialog";
import type { EngineClient } from "./engine/client";
import type { AnnotInfo, DocInfo, PageLink, Quad } from "./engine/types";
import { canOpen, isDesktop, onFullScreenLeft, onMenuChosen, openExternal, showFullScreen } from "./platform/desktop";
import { LinkLayer } from "./components/LinkLayer";
import { PageLinks, PageObjects } from "./components/edit/PageEdit";
import { ReplaceFields } from "./components/edit/ReplaceFields";
import { useContentEdit } from "./app/useContentEdit";
import { isFormTool, useForms } from "./app/useForms";
import { isRedactTool, useProtect } from "./app/useProtect";
import { useSign } from "./app/useSign";
import { PlaceSignature, SignaturesPanel } from "./components/sign";
import { RedactLayer } from "./components/protect/RedactLayer";
import { FieldsPanel } from "./components/forms/FieldsPanel";
import { PageFields } from "./components/forms/PageFields";
import { AttachmentsPanel } from "./components/panels/AttachmentsPanel";
import { LayersPanel } from "./components/panels/LayersPanel";
import { OutlinePanel } from "./components/panels/OutlinePanel";
import { PropertiesDialog } from "./components/panels/PropertiesDialog";
import { PrintDialog } from "./components/print/PrintDialog";
import { clearRecent, listRecent, noteOpened, openRecent, type RecentFile } from "./platform/recent";
import { SearchHighlights } from "./components/search/SearchHighlights";
import { SearchPanel } from "./components/search/SearchPanel";
import { useSearch } from "./components/search/useSearch";
import { CommentsPanel } from "./components/comments/CommentsPanel";
import { useComments } from "./components/comments/useComments";
import { SCALES, useReview } from "./app/useReview";
import { useConvert } from "./app/useConvert";
import { useCompare } from "./app/useCompare";
import { useAccessibility } from "./app/useAccessibility";
import { usePreflight } from "./app/usePreflight";
import { useActions } from "./app/useActions";
import { useScripts, type ScriptTriggers } from "./app/useScripts";
import { usePortfolio } from "./app/usePortfolio";
import { useMedia } from "./app/useMedia";
import { useModels } from "./app/useModels";
import type { Feature, FeatureArgs } from "./app/feature";
import { useOrganize } from "./app/useOrganize";
import { reason } from "./app/reason";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { PreferencesDialog } from "./components/PreferencesDialog";
import { chooseSaveTarget, onFileDropped, openPath, folderNextTo, pickPdf, readFile, saveNextTo, writePdf, type OpenedFile } from "./platform/files";
import { isDeleteKey } from "./platform/keys";

/** What a workspace asks of the window around it. */
export interface Shell {
  /** Open a file: here if this workspace is empty, otherwise in a new tab. */
  openFile(file: OpenedFile): void;
  /** Close this workspace's tab, or go to the next one (1) or the one before (-1). */
  closeTab(): void;
  stepTab(by: 1 | -1): void;
  /** Told the name of the open document and whether it has unsaved changes, as they change. */
  report(state: { name: string | null; unsaved: boolean }): void;
}

/** What the window around a workspace can ask of it. */
export interface WorkspaceHandle {
  load(file: OpenedFile): Promise<boolean>;
  /** Check it is fine to drop the document, offering to save it first. False if the user wants to stay. */
  confirmDiscard(): Promise<boolean>;
  save(saveAs?: boolean): Promise<boolean>;
  hasDocument(): boolean;
}

interface Props {
  engine: EngineClient;
  /** Whether this is the tab in front. Only that one answers the keyboard. */
  active: boolean;
  shell: Shell;
  /** A file to open at once. */
  initial?: OpenedFile;
  /** In development: the address of a file to open at once. */
  startUrl?: string | null;
  ref?: Ref<WorkspaceHandle>;
}

/** Width of the strip of tool buttons, in CSS pixels. */
const RAIL_WIDTH = 48;
/** The least width a Tier 8 feature's side panel is shown at, in CSS pixels. */
const FEATURE_PANEL_WIDTH = 340;

/** What the panel beside the pages can show. */
const PANELS = { pages: "Pages", bookmarks: "Bookmarks", search: "Search", comments: "Comments", fields: "Form fields", signatures: "Signatures", attachments: "Attachments", layers: "Layers" };
/** One of those, or a panel a Tier 8 feature adds, by the id it gives it. */
type Panel = keyof typeof PANELS | (string & {});

const sorted = (pages: Iterable<number>) => [...pages].sort((a, b) => a - b);

/** One open document and everything for working on it: the bars, the panels and the pages. */
export function Workspace({ engine, active, shell, initial, startUrl, ref }: Props) {
  const dialogs = useDialogs();
  /** Told of saving, printing and closing, for the document's scripts; set once the scripts feature is made. */
  const scriptTriggers = useRef<ScriptTriggers | null>(null);
  /** The open document, and opening and saving it. */
  const { doc, unsaved, error, setError, notice, setNotice, busy, run, applyDoc, load, save, sign, confirmDiscard, confirmRewrite } = useDocument(engine, dialogs, {
    opened: () => {
      setSelection(new Set());
      setSelectedAnnot(null);
      setTextSelection(null);
      view.reset();
    },
    saved: (info) => applyInfo(info, { select: [...selection], keepAnnotation: true }),
    trigger: (trigger) => scriptTriggers.current?.document(trigger) ?? Promise.resolve(false),
  });
  /** Zoom, scrolling and which pages are on screen. */
  const view = useViewport(doc?.pages);
  const { cssScale, current, viewer, scroll, goToPage, changeZoom, zoomIn, zoomOut } = view;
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
    ? "comment"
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
        message: `Delete ${selectedAnnot ? "the selected comment" : deleteTarget}?`,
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
    pickColor,
    annotate,
    moveAnnotation,
    editAnnotationText,
    deleteAnnotation,
    resizeAnnotation,
    setField,
    toggleField,
    replaceText,
    addText,
    moveText,
    place,
    flatten,
    copy,
    paste,
    pasteImage,
    pasteText,
    setOpacity,
    selectedWidth,
    pickStrokeWidth,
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
  /** Combining, splitting, cropping and numbering pages, and what goes on every page. */
  const organize = useOrganize({ engine, dialogs, doc, run, setError, setNotice, applyInfo, current, targets });
  /** Whose comments these are, the list of them, and exchanging them. */
  const review = useReview({ engine, dialogs, doc, run, setError, applyInfo, selection, selectedAnnot, setSelectedAnnot, annotate });

  // ---- Opening files ------------------------------------------------------

  /** Pick a file. It opens here if nothing is open here, and otherwise in a new tab. */
  const open = () =>
    run(async () => {
      const file = await pickPdf();
      if (file) shell.openFile(file);
    });

  /** A file dropped anywhere outside the thumbnail panel opens it. */
  const onAppDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const file = e.dataTransfer.files[0];
    if (file) shell.openFile(readFile(file));
  };

  /** Files opened lately, for the File menu. Read again whenever this document's file changes. */
  const [recent, setRecent] = useState<RecentFile[]>([]);
  useEffect(() => {
    if (!active) return;
    let stale = false;
    // In a browser the list is of files that came with a way back to them.
    const noted = doc?.handle ? noteOpened({ name: doc.name, data: doc.data, handle: doc.handle }) : Promise.resolve();
    void noted
      .then(listRecent)
      .then((list) => !stale && setRecent(list))
      .catch((err) => console.error("Could not read the list of recent files", err));
    return () => {
      stale = true;
    };
  }, [active, doc?.name, doc?.handle]); // eslint-disable-line react-hooks/exhaustive-deps
  const openRecentFile = (key: RecentFile["key"]) =>
    run(async () => {
      try {
        const file = await openRecent(key);
        if (file) shell.openFile(file);
      } catch (err) {
        // The desktop app gives its reasons as plain text.
        throw new Error(reason(err));
      } finally {
        setRecent(await listRecent().catch(() => []));
      }
    });
  const clearRecentFiles = () => run(async () => (await clearRecent(), setRecent([])));

  useImperativeHandle(ref, () => ({ load, confirmDiscard, save, hasDocument: () => !!doc }));
  useEffect(() => shell.report({ name: doc?.name ?? null, unsaved }), [doc?.name, unsaved]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (initial) void load(initial);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // Out of sight, the engines that draw are let go after a while; back in front, they start again.
  useEffect(() => {
    if (active) return engine.wake();
    const resting = window.setTimeout(() => engine.rest(), 20_000);
    return () => clearTimeout(resting);
  }, [active, engine]);

  // ---- Side panels, search and links ----------------------------------------

  const [panel, setPanel] = useState<Panel>("pages");
  /** Bumped when layers are shown or hidden: pages are drawn again, though the document has not changed. */
  const [layerRevision, setLayerRevision] = useState(0);
  const drawRevision = (doc?.revision ?? 0) + layerRevision;
  const [showProperties, setShowProperties] = useState(false);
  const [showPreferences, setShowPreferences] = useState(false);
  const [printing, setPrinting] = useState(false);
  const search = useSearch(engine, pageCount, doc?.revision ?? 0);
  const content = useContentEdit({ engine, doc, run, applyInfo, current, selection, search });
  const protect = useProtect({ engine, doc, run, applyInfo, askPassword: dialogs.askPassword, confirmRewrite, current, selection, tool, setTool });
  const convert = useConvert({ engine, dialogs, doc, run, applyInfo, current, selection, openFile: shell.openFile });
  // The Tier 8 features: each gives rows for the Tools menu, its dialogs, and where it has them a side panel and a layer over the pages.
  const featureArgs: FeatureArgs = { engine, dialogs, doc, busy, run, applyInfo, current, selection, openFile: shell.openFile, goTo: view.goTo, panel, showPanel: (id) => showPanel(id), openLink: (address) => openLink(address), active };
  const scripts = useScripts(featureArgs);
  scriptTriggers.current = scripts.triggers;
  const features: Feature[] = [
    useCompare(featureArgs),
    useAccessibility(featureArgs),
    usePreflight(featureArgs),
    useActions(featureArgs),
    scripts,
    usePortfolio(featureArgs),
    useMedia(featureArgs),
    useModels(featureArgs),
  ];
  const featurePanels = features.flatMap((feature) => feature.panels ?? []);
  const panelLabel = (id: Panel) => (PANELS as Record<string, string>)[id] ?? featurePanels.find((p) => p.id === id)?.label ?? PANELS.pages;
  /** The Tools menu: one feature's rows after another's, with a line between. */
  const tools = features
    .filter((feature) => feature.menu.length)
    .flatMap((feature, i) => (i ? [{ type: "divider" as const }, ...feature.menu] : feature.menu))
    // Some rows are ticked, so the others are set in line with them.
    .map((entry) => ("type" in entry || entry.ticked !== undefined ? entry : { ...entry, padded: true }));
  const certs = useSign({ engine, doc, sign, setError, setTool, goTo: view.goTo, listing: panel === "signatures" });
  const forms = useForms({ engine, doc, run, applyInfo, current, selection, tool, setTool, goTo: view.goTo, listing: panel === "fields" });
  /** Comments are read only while their panel is showing. */
  const comments = useComments(review.source, panel === "comments" ? pageCount : 0, doc?.revision ?? 0);
  /** Show a side panel, opening the side if it is folded away. */
  const showPanel = (id: Panel) => {
    if (thumbPanel.isCollapsed) thumbPanel.expand?.();
    // The Tier 8 panels are lists and tables with buttons, which the width that suits page thumbnails cuts off.
    if (featurePanels.some((p) => p.id === id) && thumbPanel.size < FEATURE_PANEL_WIDTH) thumbPanel.resize?.(FEATURE_PANEL_WIDTH);
    setPanel(id);
  };
  const showComments = () => {
    if (!doc) return;
    if (thumbPanel.isCollapsed) thumbPanel.expand?.();
    setPanel("comments");
  };
  /** Bumped by Find, to put the cursor in the search box again. */
  const [searchFocus, setSearchFocus] = useState(0);
  const find = () => {
    if (!doc) return;
    if (thumbPanel.isCollapsed) thumbPanel.expand?.();
    setPanel("search");
    setSearchFocus((n) => n + 1);
  };
  /** Go to the next thing found (or the one before), wherever the panel is. */
  const findAgain = (back: boolean) => {
    const hit = back ? search.previous() : search.next();
    const found = hit && search.hitsOn(hit.page)[hit.index];
    if (hit && found) view.goTo(hit.page, [found.quads[0][0], found.quads[0][1]]);
  };

  /** Open a web or mail address from the document, once the user has seen it and agreed. */
  const openLink = async (address: string) => {
    if (!canOpen(address)) return setError(`The program cannot open this link: ${address.slice(0, 200)}`);
    const choice = await dialogs.choose({
      title: "Open this link?",
      message: address.length > 300 ? address.slice(0, 300) + "…" : address,
      buttons: [
        { id: "open", label: "Open", kind: "primary" },
        { id: "cancel", label: "Cancel" },
      ],
    });
    if (choice === "open") await openExternal(address).catch((err) => setError(`The program cannot open the link: ${err.message ?? err}`));
  };
  const followLink = (link: PageLink) => {
    if (link.page !== null) view.goTo(link.page, link.at);
    else if (link.uri) void openLink(link.uri);
  };

  const saveAttachment = async (name: string, bytes: Uint8Array) => {
    const target = await chooseSaveTarget(name, true);
    if (target) await writePdf(new Blob([bytes as Uint8Array<ArrayBuffer>]), name, target);
  };

  // ---- Full screen ---------------------------------------------------------

  /** Full screen shows one page at a time, fitted, with nothing around it; leaving it puts the view back as it was. */
  const [fullScreen, setFullScreen] = useState(false);
  const beforeFullScreen = useRef<{ layout: PageLayout; fit: Fit; zoom: number } | null>(null);
  const toggleFullScreen = async () => {
    if (!doc && !fullScreen) return;
    const on = !fullScreen;
    await showFullScreen(on).catch((err) => console.error("Could not change full screen", err));
    setFullScreen(on);
  };
  useEffect(() => {
    if (fullScreen) {
      beforeFullScreen.current = { layout: view.pageLayout, fit: view.fit, zoom: view.zoom };
      view.changeLayout({ across: view.pageLayout.across, continuous: false });
      // Once the bars are gone and the viewer has its new size.
      const fitted = requestAnimationFrame(() => view.fitTo("page"));
      return () => cancelAnimationFrame(fitted);
    }
    const before = beforeFullScreen.current;
    beforeFullScreen.current = null;
    if (!before) return;
    view.changeLayout(before.layout);
    if (before.fit === "none") changeZoom(before.zoom);
    else view.fitTo(before.fit);
  }, [fullScreen]); // eslint-disable-line react-hooks/exhaustive-deps
  // Left by other means (the browser's own Esc): follow.
  useEffect(() => onFullScreenLeft(() => setFullScreen(false)), []);

  // ---- Global input ------------------------------------------------------

  const onKey = (e: KeyboardEvent) => {
    const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
    const inThumbs = e.target instanceof Element && !!e.target.closest(".thumbs");
    if (e.key === "Escape") {
      // Esc inside a pop-up or dialog only closes it.
      if (e.target instanceof Element && e.target.closest("[popover], dialog")) return;
      if (fullScreen) return void toggleFullScreen();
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
    if (isDeleteKey(e) && inThumbs && pageCount > targets.length) {
      e.preventDefault();
      return void remove();
    }
    if ((e.ctrlKey || e.metaKey) && e.key === "Tab") {
      e.preventDefault();
      return shell.stepTab(e.shiftKey ? -1 : 1);
    }
    if (e.key === "F11" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "l")) {
      e.preventDefault();
      return void toggleFullScreen();
    }
    if (!typing && doc && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // Keys that move through the document. With all pages in one column the browser's own scrolling does for Page Up and Down.
      const moves: Record<string, (() => void) | false> = {
        Home: () => goToPage(0),
        End: () => goToPage(pageCount - 1),
        PageDown: !view.pageLayout.continuous && (() => view.step(1)),
        PageUp: !view.pageLayout.continuous && (() => view.step(-1)),
        ArrowRight: !inThumbs && !selectedAnnot && (() => view.step(1)),
        ArrowLeft: !inThumbs && !selectedAnnot && (() => view.step(-1)),
      };
      const move = moves[e.key];
      if (move) {
        e.preventDefault();
        return move();
      }
    }
    if (e.key === "F3") {
      e.preventDefault();
      return findAgain(e.shiftKey);
    }
    if (!(e.ctrlKey || e.metaKey)) return;
    if (e.shiftKey && (e.key === "+" || e.key === "=" || e.key === "-" || e.key === "_")) {
      // Ctrl+Shift+Plus and Minus turn the view, as in Acrobat.
      e.preventDefault();
      return view.turnView(e.key === "-" || e.key === "_" ? -1 : 1);
    }
    const actions: Record<string, (() => void) | false> = {
      o: open,
      w: () => shell.closeTab(),
      f: find,
      g: () => findAgain(e.shiftKey),
      d: () => doc && setShowProperties(true),
      // Always taken, so that the browser never prints the app's own screen.
      p: () => doc && setPrinting(true),
      s: () => save(e.shiftKey),
      "=": zoomIn,
      "+": zoomIn,
      "-": zoomOut,
      "0": () => view.fitTo("page"),
      "1": () => changeZoom(1),
      "2": () => view.fitTo("width"),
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
    else shell.openFile(file);
  };

  const handlers = useRef({ onKey, onPaste, load, save, confirmDiscard, onDropped, undo, redo });
  handlers.current = { onKey, onPaste, load, save, confirmDiscard, onDropped, undo, redo };

  useEffect(() => {
    // Only the tab in front answers the keyboard.
    if (!active) return;
    const key = (e: KeyboardEvent) => handlers.current.onKey(e);
    const paste = (e: ClipboardEvent) => handlers.current.onPaste(e);
    window.addEventListener("keydown", key);
    window.addEventListener("paste", paste);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("paste", paste);
    };
  }, [active]);

  useEffect(() => {
    if (active) document.title = doc ? `${unsaved ? "• " : ""}${doc.name} – PDF Editor` : "PDF Editor";
    // In a browser tab only the browser's own leave-page prompt can stop a
    // close. The desktop window uses the in-app dialog instead (see below).
    if (!unsaved || isDesktop) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [doc, unsaved, active]);

  useEffect(() => {
    if (active) return onFileDropped((file, at) => void handlers.current.onDropped(file, at));
  }, [active]);

  // Undo and Redo chosen in the system's menu bar: a text box being typed in takes them as its own, as it does the keys.
  useEffect(() => {
    if (!active) return;
    return onMenuChosen((command) => {
      const at = document.activeElement;
      const typing = at instanceof HTMLInputElement || at instanceof HTMLTextAreaElement || (at instanceof HTMLElement && at.isContentEditable);
      if (typing) document.execCommand(command);
      else if (command === "undo") void handlers.current.undo();
      else if (command === "redo") void handlers.current.redo();
    });
  }, [active]);

  useEffect(() => {
    // For the browser tests, which cannot work a file picker: open a file handle directly, in the tab in front.
    if (import.meta.env.DEV && active) {
      (window as unknown as { __openHandle?: unknown }).__openHandle = async (handle: FileSystemFileHandle) =>
        handlers.current.load(readFile(await handle.getFile(), handle));
      // The same for the desktop app, by path.
      (window as unknown as { __openPath?: unknown }).__openPath = async (path: string) =>
        handlers.current.load(await openPath(path));
      // And Save As to a path, in place of its dialog.
      // And the folder a split goes into, in place of its dialog.
      (window as unknown as { __folderNext?: unknown }).__folderNext = (path: string) => folderNextTo(path);
      // And the file the next save dialog would have given, without saving.
      (window as unknown as { __saveNext?: unknown }).__saveNext = (path: string) => saveNextTo(path);
      (window as unknown as { __saveAs?: unknown }).__saveAs = async (path: string) => {
        await saveNextTo(path);
        return handlers.current.save(true);
      };
    }
  }, [active]);

  // Development aid: ?open=/dev/sample.pdf loads a file served by the dev server,
  // and ?open=file:<path> has the desktop app open a file on disk as if it had been picked.
  useEffect(() => {
    const url = startUrl;
    if (!url) return;
    if (url.startsWith("file:")) {
      openPath(url.slice(5))
        .then((file) => handlers.current.load(file))
        .catch((err) => setError(`The program cannot open ${url.slice(5)}: ${reason(err)}`));
      return;
    }
    fetch(url)
      .then(async (res) => {
        if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
        return handlers.current.load({ name: url.split("/").pop() || "document.pdf", data: await res.blob() });
      })
      .catch((err) => setError(`The program cannot load ${url}: ${err.message}`));
  }, []);

  const [pageDialog, setPageDialog] = useState<"insert" | "extract" | null>(null);

  // The thumbnail panel can be dragged wider or narrower; its width is remembered.
  const thumbPanel = useResizable({
    defaultSize: 168,
    minSize: 120,
    maxSize: 480,
    autoSaveId: "pdf-editor.thumbs",
  });

  // Thumbnails fill the panel, less its padding.
  const thumbWidth = Math.max(thumbPanel.size - 48, 60);

  return (
    <div className={fullScreen ? "app full-screen" : "app"} data-behind={active ? undefined : ""} onDragOver={(e) => e.preventDefault()} onDrop={onAppDrop}>
      {dialogs.element}
      {organize.element}
      {content.element}
      {forms.element}
      {protect.element}
      {convert.element}
      {features.map((feature, i) => (
        <Fragment key={i}>{feature.element}</Fragment>
      ))}
      {certs.element}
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
      {printing && doc && (
        <PrintDialog
          engine={engine}
          pages={doc.pages}
          current={current}
          selection={sorted(selection)}
          willPrint={async () => void (await scripts.triggers.document("WP"))}
          didPrint={async () => void (await scripts.triggers.document("DP"))}
          onClose={() => setPrinting(false)}
        />
      )}
      {showPreferences && (
        <PreferencesDialog author={review.author} onAuthor={review.setAuthorName} settings={features.flatMap((feature) => feature.settings ?? [])} unit={review.unit} units={SCALES.map((s) => ({ label: s.label, value: s.scale.unit }))} onUnit={review.setUnit} onClose={() => setShowPreferences(false)} />
      )}
      {showProperties && doc && (
        <PropertiesDialog
          engine={engine}
          fileName={doc.name}
          fileSize={doc.data.size}
          pageSize={doc.pages[current] ?? null}
          onClose={() => setShowProperties(false)}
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
        topNav={
          <TopBar
            message={
              error ? <Banner status="error" title={error} isDismissable onDismiss={() => setError(null)} /> : notice ? <Banner status="info" title={notice} isDismissable onDismiss={() => setNotice(null)} /> : undefined
            }
            active={active}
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
            fullScreen={toggleFullScreen}
            find={find}
            properties={() => setShowProperties(true)}
            print={() => setPrinting(true)}
            recent={recent}
            openRecent={openRecentFile}
            clearRecent={clearRecentFiles}
            review={review}
            organize={organize.open}
            form={forms.open}
            protect={protect.open}
            convert={convert.open}
            tools={tools}
            preferences={() => setShowPreferences(true)}
            sign={(kind) => (kind === "panel" ? setPanel("signatures") : certs.open(kind))}
            showComments={showComments}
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
                  else if (id === "addpicture") {
                    // The picture lands on the page ready to be moved into place.
                    setTool("editobjects");
                    void content.addPicture();
                  } else setTool(id);
                  content.clear();
                  if (!isFormTool(id)) forms.clear();
                  if (!isRedactTool(id)) protect.clear();
                }}
                palette={PALETTE}
                color={activeColor}
                canPickColor={tool !== "select" || !!selectedAnnot}
                onPickColor={pickColor}
                strokeWidths={STROKE_WIDTHS}
                strokeWidth={selectedWidth ?? strokeWidth}
                onStrokeWidth={pickStrokeWidth}
                opacity={tool === "select" && selectedAnnot ? selectedAnnot.info.opacity : null}
                onOpacity={setOpacity}
                deleteTarget={deleteTarget}
                onDelete={confirmDelete}
                onFlatten={flatten}
              />
              <div className="side-panel">
                <div className="side-head">
                  <DropdownMenu
                    button={{ label: panelLabel(panel), variant: "ghost", size: "sm" }}
                    menuWidth={180}
                    items={[...(Object.keys(PANELS) as Panel[]), ...featurePanels.map((p) => p.id)].map((id) => ({ label: panelLabel(id), onClick: () => showPanel(id) }))}
                  />
                </div>
                {panel === "pages" && (
                  <Thumbnails
                    engine={engine}
                    pages={doc.pages}
                    revision={drawRevision}
                    width={thumbWidth}
                    current={current}
                    selection={selection}
                    onSelect={setSelection}
                    onGoTo={goToPage}
                    onMove={move}
                    onDropFile={insertFile}
                  />
                )}
                {panel === "bookmarks" && (
                  <OutlinePanel engine={engine} revision={doc.revision} current={current} onGoTo={view.goTo} onOpenUri={openLink} onActivate={scripts.triggers.bookmark} edit={content.bookmarks} />
                )}
                {panel === "search" && <SearchPanel key={searchFocus} search={search} onGoTo={(page, hit) => view.goTo(page, [hit.quads[0][0], hit.quads[0][1]])} autoFocus replace={<ReplaceFields {...content.replaceFields} onShowSkipped={(page) => view.goTo(page, null)} />} />}
                {panel === "comments" && (
                  <CommentsPanel
                    comments={comments}
                    source={review.source}
                    author={review.author}
                    selected={selectedAnnot && { page: selectedAnnot.page, id: selectedAnnot.info.id }}
                    onSelect={(page, comment) => {
                      setTool("select");
                      setSelectedAnnot({ page, info: comment });
                      view.goTo(page, [comment.bounds[0], comment.bounds[1]]);
                    }}
                  />
                )}
                {panel === "attachments" && <AttachmentsPanel engine={engine} revision={doc.revision} onSave={saveAttachment} />}
                {panel === "fields" && <FieldsPanel {...forms.panel} />}
                {panel === "signatures" && <SignaturesPanel {...certs.panel} />}
                {panel === "layers" && <LayersPanel engine={engine} revision={doc.revision} onChanged={() => setLayerRevision((n) => n + 1)} />}
                {featurePanels.find((p) => p.id === panel)?.render()}
              </div>
              <ResizeHandle resizable={thumbPanel} direction="horizontal" hasDivider label="Resize the page panel" />
            </div>
          ) : undefined
        }
      >
        <div className="viewer" ref={view.setViewer}>
          {doc ? (
            <div className="pages" style={{ height: scroll.height, minWidth: view.width }}>
            {view.visibleRows.map((row) => (
              <div className="page-slot" key={row.pages[0]} style={{ top: row.top - scroll.shift }}>
              <div className="page-row">
              {row.pages.map((i) => {
              const page = doc.pages[i];
              if (!page) return null;
              return (
              <PageCanvas
                key={i}
                turn={view.turn}
                engine={engine}
                index={i}
                page={page}
                cssScale={cssScale}
                revision={drawRevision}
                root={viewer}
                overlay={(visible) => (
                  <>
                  {search.total > 0 && (
                    <SearchHighlights hits={search.hitsOn(i)} activeIndex={search.active?.page === i ? search.active.index : null} page={page} />
                  )}
                  <AnnotationLayer
                    engine={engine}
                    index={i}
                    page={page}
                    cssScale={cssScale}
                    revision={doc.revision}
                    visible={visible}
                    turn={view.turn}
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
                    onAttach={(at) => void review.attachAt(i, at)}
                    measureScale={review.scale}
                    onResize={(id, sx, sy) => resizeAnnotation(i, id, sx, sy)}
                    onSetField={(id, value) => setField(i, id, value)}
                    onToggleField={(id) => toggleField(i, id)}
                    scripting={scripts.fields}
                    onReplaceText={(line, parts) => replaceText(i, line, parts)}
                    onAddText={(box, text, style) => addText(i, box, text, style)}
                    onRedactText={(quads) => void protect.addTextMark(i, quads)}
                    onMoveText={(paragraph, box) => moveText(i, paragraph, box)}
                  />
                  {tool === "select" && (
                    <LinkLayer engine={engine} index={i} page={page} revision={doc.revision} visible={visible} onFollow={followLink} />
                  )}
                  {tool === "editobjects" && (
                    <PageObjects engine={engine} index={i} page={page} revision={doc.revision} visible={visible} scale={cssScale} turn={view.turn} {...content.objectsOn(i)} />
                  )}
                  {isRedactTool(tool) && visible && <RedactLayer page={page} scale={cssScale} turn={view.turn} {...protect.marksOn(i)} />}
                  {tool === "certsign" && visible && <PlaceSignature page={page} turn={view.turn} onPlace={(bounds) => certs.placeAt(i, bounds)} />}
                  {isFormTool(tool) && (
                    <PageFields engine={engine} index={i} page={page} revision={doc.revision} visible={visible} scale={cssScale} turn={view.turn} {...forms.fieldsOn(i)} />
                  )}
                  {tool === "editlinks" && (
                    <PageLinks engine={engine} index={i} page={page} revision={doc.revision} visible={visible} scale={cssScale} turn={view.turn} {...content.linksOn(i)} />
                  )}
                  {features.map((feature, n) => feature.pageLayer && <Fragment key={n}>{feature.pageLayer(i, page, { scale: cssScale, turn: view.turn, visible })}</Fragment>)}
                  </>
                )}
              />
              );
              })}
              </div>
              </div>
            ))}
            </div>
          ) : (
            <div className="empty">
              <EmptyState
                title={busy ? "Open in progress" : "No document open"}
                description={busy ? undefined : "Open a PDF or drop a PDF here."}
                actions={busy ? undefined : <Button variant="primary" label="Open PDF" onClick={open} />}
              />
            </div>
          )}
        </div>
      </AppShell>
    </div>
  );
}
