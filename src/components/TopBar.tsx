import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import type { OrganizeKind } from "../app/useOrganize";
import type { FormKind } from "../app/useForms";
import type { ConvertKind } from "../app/useConvert";
import type { ProtectKind } from "../app/useProtect";
import { SCALES, type useReview } from "../app/useReview";
import { Toolbar } from "@astryxdesign/core/Toolbar";
import type { OpenDoc } from "../app/useDocument";
import type { RecentFile } from "../platform/recent";
import type { useViewport } from "../app/useViewport";
import { shortcut } from "../platform/keys";
import { hasMenuBar, showInMenuBar, type AppMenu, type MenuEntry } from "../platform/menu";

/** A keyboard shortcut, shown at the end of a menu row. `onApple` is the shortcut there, when it is another one. */
const key = (keys: string, onApple?: string) => <span className="menu-key">{shortcut(keys, onApple)}</span>;

interface Props {
  /** A message for the user. It shows across the top of the page area, below the bar, and moves nothing. */
  message?: React.ReactNode;
  /** Whether this is the document in front: the one whose menus a system menu bar shows. */
  active: boolean;
  doc: OpenDoc | null;
  busy: boolean;
  unsaved: boolean;
  view: ReturnType<typeof useViewport>;
  pageCount: number;
  /** Pages the toolbar's page tools act on. */
  targets: number[];
  /** Pages explicitly selected in the thumbnail panel. */
  selection: ReadonlySet<number>;
  /** Selected page text, if any; only whether there is some matters here. */
  textSelection: object | null;
  /** What Delete would remove, or null when there is nothing it can. */
  deleteTarget: string | null;
  open: () => unknown;
  save: (saveAs?: boolean, optimize?: boolean) => unknown;
  setPageDialog: (dialog: "insert" | "extract") => void;
  undo: () => unknown;
  redo: () => unknown;
  copy: () => unknown;
  paste: () => unknown;
  confirmDelete: () => unknown;
  rotate: (degrees: number) => unknown;
  fullScreen: () => unknown;
  find: () => unknown;
  properties: () => unknown;
  print: () => unknown;
  /** Files opened lately, most recent first. */
  recent: RecentFile[];
  openRecent: (key: RecentFile["key"]) => unknown;
  clearRecent: () => unknown;
  /** Reviewing: the user's name, exchanging comments, the measuring scale. */
  review: ReturnType<typeof useReview>;
  showComments: () => unknown;
  /** Open one of the dialogs for organizing pages. */
  organize: (kind: OrganizeKind) => unknown;
  /** Do one of the things in the Form menu. */
  form: (kind: FormKind) => unknown;
  /** Do one of the things in the Protect menu. */
  protect: (kind: ProtectKind) => unknown;
  convert: (kind: ConvertKind) => unknown;
  /** The rows of the Tools menu, which the Tier 8 features give. */
  tools: MenuEntry[];
  /** Sign with a certificate (at a place dragged out, or with nothing shown), or show the signatures there are. */
  sign: (kind: "sign" | "invisible" | "panel") => unknown;
}

/** A menu row's label, ticked when it is the choice in effect. */
const ticked = (on: boolean, label: string) => (on ? `✓ ${label}` : `   ${label}`);

/** A menu entry as a row of a menu drawn in the window. */
const row = (entry: MenuEntry) =>
  "type" in entry
    ? entry
    : {
        label: entry.ticked !== undefined ? ticked(entry.ticked, entry.label) : entry.padded ? `   ${entry.label}` : entry.label,
        description: entry.description,
        endContent: entry.keys ? key(entry.keys, entry.keysOnApple) : undefined,
        variant: entry.destructive ? ("destructive" as const) : undefined,
        isDisabled: entry.isDisabled,
        onClick: entry.onClick,
      };

/** The bar across the top: the File and Edit menus, zoom, page number, rotation and status. */
export function TopBar({
  message,
  active,
  doc,
  busy,
  unsaved,
  view,
  pageCount,
  targets,
  selection,
  textSelection,
  deleteTarget,
  open,
  save,
  setPageDialog,
  undo,
  redo,
  copy,
  paste,
  confirmDelete,
  rotate,
  fullScreen,
  find,
  properties,
  print,
  recent,
  openRecent,
  clearRecent,
  review,
  showComments,
  organize,
  form,
  protect,
  convert,
  tools,
  sign,
}: Props) {
  const { fit, pageLayout } = view;
  const { zoom, current, goToPage, zoomIn, zoomOut, fitWidth } = view;
  const [pageInput, setPageInput] = useState("1");
  useEffect(() => setPageInput(String(current + 1)), [current]);

  const pagesLabel = targets.length === 1 ? "page" : `${targets.length} pages`;

  /** The menus, the same whether they are drawn in this bar or handed to the system's menu bar. */
  const menus: AppMenu[] = [
  {
    label: "File",
    width: 300,
    items: [
      { label: "Open…", keys: "Ctrl+O", onClick: () => void open() },
      { label: "Save", keys: "Ctrl+S", isDisabled: !doc || busy, onClick: () => void save() },
      {
        label: "Save as…",
        keys: "Ctrl+Shift+S",
        isDisabled: !doc || busy,
        onClick: () => void save(true),
      },
      {
        label: "Save optimized",
        description: "Write the file again without unused data",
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
      { type: "divider" },
      { label: "Export…", description: "As Word, Excel, PowerPoint, images or text", isDisabled: !doc || busy, onClick: () => void convert("export") },
      { label: "Create PDF from images…", isDisabled: busy, onClick: () => void convert("fromPictures") },
      { label: "Recognize text…", description: "Find the text in scanned pages", isDisabled: !doc || busy, onClick: () => void convert("ocr") },
      { label: "Decrease file size…", description: "See the size of each part. Save a smaller copy.", isDisabled: !doc || busy, onClick: () => void convert("optimize") },
      { label: "Save as PDF/A or PDF/X…", description: "For archives or for print production", isDisabled: !doc || busy, onClick: () => void convert("standard") },
      { type: "divider" },
      { label: "Print…", keys: "Ctrl+P", isDisabled: !doc || busy, onClick: () => void print() },
      { label: "Properties…", keys: "Ctrl+D", isDisabled: !doc, onClick: () => void properties() },
      ...(recent.length
        ? [
            { type: "divider" as const },
            ...recent.slice(0, 8).map((file) => ({
              label: file.name,
              description: file.exists ? file.folder || undefined : "File not found",
              onClick: () => void openRecent(file.key),
            })),
            { label: "Clear recent files", onClick: () => void clearRecent() },
          ]
        : []),
    ],
  },
  {
    label: "Edit",
    width: 240,
    items: [
      { label: "Undo", system: "undo", keys: "Ctrl+Z", isDisabled: !doc?.canUndo, onClick: () => void undo() },
      { label: "Redo", system: "redo", keys: "Ctrl+Y", keysOnApple: "Ctrl+Shift+Z", isDisabled: !doc?.canRedo, onClick: () => void redo() },
      { type: "divider" },
      { label: "Copy", system: "copy", keys: "Ctrl+C", isDisabled: !textSelection, onClick: () => void copy() },
      {
        label: "Paste",
        system: "paste",
        keys: "Ctrl+V",
        isDisabled: !doc,
        onClick: () => void paste(),
      },
      { type: "divider" },
      { label: "Find…", keys: "Ctrl+F", isDisabled: !doc, onClick: () => void find() },
      { type: "divider" },
      {
        label: deleteTarget ? `Delete ${deleteTarget}…` : "Delete…",
        keys: "Del",
        destructive: true,
        isDisabled: !deleteTarget,
        onClick: () => void confirmDelete(),
      },
    ],
  },
  {
    label: "Pages",
    width: 280,
    items: [
      { label: "Combine files…", description: "Add other PDFs to this document", isDisabled: !doc || busy, onClick: () => void organize("merge") },
      { label: "Split…", description: "Into several files", isDisabled: !doc || busy, onClick: () => void organize("split") },
      { type: "divider" },
      { label: "Insert blank pages…", isDisabled: !doc || busy, onClick: () => void organize("blank") },
      { label: "Replace pages…", description: "With pages from another PDF", isDisabled: !doc || busy, onClick: () => void organize("replace") },
      { label: "Collate pages…", description: "By the page number printed on each page", isDisabled: !doc || busy, onClick: () => void organize("collate") },
      { label: "Straighten pages…", description: "Remove the tilt of scanned pages", isDisabled: !doc || busy, onClick: () => void organize("straighten") },
      { label: "Crop…", isDisabled: !doc || busy, onClick: () => void organize("crop") },
      { label: "Change page size…", isDisabled: !doc || busy, onClick: () => void organize("resize") },
      { label: "Number pages…", description: "The page numbers that the user sees, for example i, ii, iii", isDisabled: !doc || busy, onClick: () => void organize("labels") },
      { type: "divider" },
      { label: "Header and footer…", description: "Page numbers, dates, Bates numbers", isDisabled: !doc || busy, onClick: () => void organize("headerFooter") },
      { label: "Watermark…", isDisabled: !doc || busy, onClick: () => void organize("watermark") },
      { label: "Background…", isDisabled: !doc || busy, onClick: () => void organize("background") },
    ],
  },
  {
    label: "Form",
    width: 300,
    items: [
      { label: "Find fields automatically…", description: "Find lines and boxes for form fields", isDisabled: !doc || busy, onClick: () => void form("detect") },
      { type: "divider" },
      { label: "Export form data…", description: "Only the field values, as a file", isDisabled: !doc || busy, onClick: () => void form("export") },
      { label: "Import form data…", description: "Fill the form from a file", isDisabled: !doc || busy, onClick: () => void form("import") },
      { label: "Reset form", description: "Set each field to its default value", isDisabled: !doc || busy, onClick: () => void form("reset") },
    ],
  },
  {
    label: "Protect",
    width: 320,
    items: [
      { label: "Protect with a password…", description: "Also select what users can do", isDisabled: !doc || busy, onClick: () => void protect("security") },
      { type: "divider" },
      { label: "Find text to redact…", description: "Words, or patterns such as email addresses", isDisabled: !doc || busy, onClick: () => void protect("find") },
      { label: "Mark pages for redaction", description: "The selected pages, or this page", isDisabled: !doc || busy, onClick: () => void protect("pages") },
      { label: "Apply redactions…", description: "Permanently remove the marked content", isDisabled: !doc || busy, onClick: () => void protect("apply") },
      { type: "divider" },
      { label: "Remove hidden information…", description: "Metadata, comments, attachments and other data", isDisabled: !doc || busy, onClick: () => void protect("hidden") },
      { type: "divider" },
      { label: "Sign with a certificate…", description: "Drag a box for the signature", isDisabled: !doc || busy, onClick: () => void sign("sign") },
      { label: "Sign without a visible signature…", description: "The pages do not change", isDisabled: !doc || busy, onClick: () => void sign("invisible") },
      { label: "Show signatures", description: "The signers, and if each signature is still valid", isDisabled: !doc, onClick: () => void sign("panel") },
    ],
  },
  ...(tools.length ? [{ label: "Tools", width: 320, items: tools }] : []),
  {
    label: "Comment",
    width: 300,
    items: [
      { label: "Show comments", padded: true, isDisabled: !doc, onClick: () => void showComments() },
      {
        label: "Your name…", padded: true,
        description: review.author ? `Your comments show the name “${review.author}”` : "Your comments do not show a name",
        onClick: () => void review.askAuthor(),
      },
      { type: "divider" },
      { label: "Import comments…", padded: true, description: "From an XFDF or FDF file", isDisabled: !doc || busy, onClick: () => void review.importComments() },
      { label: "Export comments as XFDF…", padded: true, isDisabled: !doc || busy, onClick: () => void review.exportComments("xfdf") },
      { label: "Export comments as FDF…", padded: true, isDisabled: !doc || busy, onClick: () => void review.exportComments("fdf") },
      { label: "Save a summary of comments…", padded: true, isDisabled: !doc || busy, onClick: () => void review.saveSummary() },
      { type: "divider" },
      ...SCALES.map(({ label, scale }) => ({
        label: `Measure in: ${label.toLowerCase()}`,
        ticked: review.scale.unit === scale.unit && Math.abs(review.scale.pointsPerUnit - scale.pointsPerUnit) < 1e-9,
        onClick: () => review.setScale(scale),
      })),
      {
        label: "Measure to a scale…",
        ticked: !SCALES.some(({ scale }) => review.scale.unit === scale.unit && Math.abs(review.scale.pointsPerUnit - scale.pointsPerUnit) < 1e-9),
        description: "For drawings: the length that one inch on the page shows",
        onClick: () => void review.askScale(),
      },
    ],
  },
  {
    label: "View",
    width: 260,
    items: [
      { label: "Fit page", ticked: fit === "page", keys: "Ctrl+0", isDisabled: !doc, onClick: () => view.fitTo("page") },
      { label: "Fit width", ticked: fit === "width", keys: "Ctrl+2", isDisabled: !doc, onClick: () => view.fitTo("width") },
      { label: "Actual size", ticked: fit === "none" && Math.abs(zoom - 1) < 0.001, keys: "Ctrl+1", isDisabled: !doc, onClick: () => view.changeZoom(1) },
      { type: "divider" },
      {
        label: "Scroll through pages",
        ticked: pageLayout.continuous,
        isDisabled: !doc,
        onClick: () => view.changeLayout({ ...pageLayout, continuous: true }),
      },
      {
        label: "One page at a time",
        ticked: !pageLayout.continuous,
        isDisabled: !doc,
        onClick: () => view.changeLayout({ ...pageLayout, continuous: false }),
      },
      {
        label: "Two pages side by side",
        ticked: pageLayout.across === 2,
        isDisabled: !doc,
        onClick: () => view.changeLayout({ ...pageLayout, across: pageLayout.across === 2 ? 1 : 2 }),
      },
      { type: "divider" },
      {
        label: "Rotate view clockwise", padded: true,
        description: "This changes only the view. The file does not change.",
        keys: "Ctrl+Shift++",
        isDisabled: !doc,
        onClick: () => view.turnView(1),
      },
      { label: "Rotate view counterclockwise", padded: true, keys: "Ctrl+Shift+-", isDisabled: !doc, onClick: () => view.turnView(-1) },
      { type: "divider" },
      { label: "Full screen", padded: true, keys: "F11", keysOnApple: "Ctrl+L", isDisabled: !doc, onClick: () => void fullScreen() },
    ],
  },
  ];
  // The menus drawn in the window act as one menu bar. While one menu is open, the pointer opens each
  // other menu that it moves across. Each menu gets the room below the bar, so no menu covers the bar.
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const [menuRoom, setMenuRoom] = useState(300);
  const triggers = useRef(new Map<string, HTMLElement>());
  useLayoutEffect(() => {
    const measure = () => {
      const first = triggers.current.values().next().value;
      if (first) setMenuRoom(Math.max(160, Math.floor(window.innerHeight - first.getBoundingClientRect().bottom - 28)));
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  });
  useEffect(() => {
    if (openMenu === null) return;
    const onMove = (e: PointerEvent) => {
      for (const [label, el] of triggers.current) {
        if (label === openMenu) continue;
        const r = el.getBoundingClientRect();
        if (e.clientX >= r.left && e.clientX < r.right && e.clientY >= r.top && e.clientY < r.bottom) {
          setOpenMenu(label);
          // The pointer opened this menu, so no row shows as the selected row. The keyboard stays in the menu.
          const menu = el.getAttribute("aria-controls");
          window.setTimeout(() => menu && document.getElementById(menu)?.focus({ preventScroll: true }), 60);
          return;
        }
      }
    };
    document.addEventListener("pointermove", onMove, true);
    return () => document.removeEventListener("pointermove", onMove, true);
  }, [openMenu]);

  // The window in front owns the system's menu bar, where there is one.
  useEffect(() => {
    if (active) showInMenuBar(menus);
  });

  return (
    <div className="bars">
      {message && <div className="bar-message">{message}</div>}
      <Toolbar
        label="Document"
        size="sm"
        dividers={["bottom"]}
        className="bar"
        startContent={
          <>
            {!hasMenuBar && (
              <>
                {menus.map((menu) => (
                  <DropdownMenu
                    key={menu.label}
                    button={{
                      label: menu.label,
                      variant: "ghost",
                      ref: (el: HTMLElement | null) => {
                        if (el) triggers.current.set(menu.label, el);
                        else triggers.current.delete(menu.label);
                      },
                    }}
                    hasChevron={false}
                    menuWidth={menu.width}
                    menuMaxHeight={menuRoom}
                    isMenuOpen={openMenu === menu.label}
                    onOpenChange={(isOpen) => setOpenMenu((now) => (isOpen ? menu.label : now === menu.label ? null : now))}
                    items={menu.items.map(row)}
                  />
                ))}
                <Divider orientation="vertical" variant="strong" />
              </>
            )}
            <Button variant="ghost" label="Zoom out" tooltip={`Zoom out (${shortcut("Ctrl+-")})`} isDisabled={!doc} onClick={zoomOut}>
              −
            </Button>
            <span className="zoom-label">{Math.round(zoom * 100)}%</span>
            <Button variant="ghost" label="Zoom in" tooltip={`Zoom in (${shortcut("Ctrl+=")})`} isDisabled={!doc} onClick={zoomIn}>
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
              {textSelection && <span className="selection-count">{shortcut("Ctrl+C")} to copy · </span>}
              {selection.size > 0 && <span className="selection-count">{selection.size} selected · </span>}
              {doc && `${doc.name}${unsaved ? " (unsaved)" : ""}`}
            </span>
          </>
        }
      />
    </div>
  );
}
