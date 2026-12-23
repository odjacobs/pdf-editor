import { useEffect, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import type { OrganizeKind } from "../app/useOrganize";
import type { FormKind } from "../app/useForms";
import type { ProtectKind } from "../app/useProtect";
import { SCALES, type useReview } from "../app/useReview";
import { Toolbar } from "@astryxdesign/core/Toolbar";
import type { OpenDoc } from "../app/useDocument";
import type { RecentFile } from "../platform/recent";
import type { useViewport } from "../app/useViewport";

/** A keyboard shortcut, shown at the end of a menu row. */
const key = (keys: string) => <span className="menu-key">{keys}</span>;

interface Props {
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
  /** Sign with a certificate (at a place dragged out, or with nothing shown), or show the signatures there are. */
  sign: (kind: "sign" | "invisible" | "panel") => unknown;
}

/** A menu row's label, ticked when it is the choice in effect. */
const ticked = (on: boolean, label: string) => (on ? `✓ ${label}` : `   ${label}`);

/** The bar across the top: the File and Edit menus, zoom, page number, rotation and status. */
export function TopBar({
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
  sign,
}: Props) {
  const { fit, pageLayout } = view;
  const { zoom, current, goToPage, zoomIn, zoomOut, fitWidth } = view;
  const [pageInput, setPageInput] = useState("1");
  useEffect(() => setPageInput(String(current + 1)), [current]);

  const pagesLabel = targets.length === 1 ? "page" : `${targets.length} pages`;

  return (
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
                { type: "divider" },
                { label: "Print…", endContent: key("Ctrl+P"), isDisabled: !doc || busy, onClick: () => void print() },
                { label: "Properties…", endContent: key("Ctrl+D"), isDisabled: !doc, onClick: () => void properties() },
                ...(recent.length
                  ? [
                      { type: "divider" as const },
                      ...recent.slice(0, 8).map((file) => ({
                        label: file.name,
                        description: file.exists ? file.folder || undefined : "No longer there",
                        onClick: () => void openRecent(file.key),
                      })),
                      { label: "Clear recent files", onClick: () => void clearRecent() },
                    ]
                  : []),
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
                { label: "Find…", endContent: key("Ctrl+F"), isDisabled: !doc, onClick: () => void find() },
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
            <DropdownMenu
              button={{ label: "Pages", variant: "ghost" }}
              hasChevron={false}
              menuWidth={280}
              items={[
                { label: "Combine files…", description: "Add other PDFs to this one", isDisabled: !doc || busy, onClick: () => void organize("merge") },
                { label: "Split…", description: "Into several files", isDisabled: !doc || busy, onClick: () => void organize("split") },
                { type: "divider" },
                { label: "Insert blank pages…", isDisabled: !doc || busy, onClick: () => void organize("blank") },
                { label: "Replace pages…", description: "With pages of another PDF", isDisabled: !doc || busy, onClick: () => void organize("replace") },
                { label: "Crop…", isDisabled: !doc || busy, onClick: () => void organize("crop") },
                { label: "Change page size…", isDisabled: !doc || busy, onClick: () => void organize("resize") },
                { label: "Number pages…", description: "The page numbers readers see, such as i, ii, iii", isDisabled: !doc || busy, onClick: () => void organize("labels") },
                { type: "divider" },
                { label: "Header and footer…", description: "Page numbers, dates, Bates numbers", isDisabled: !doc || busy, onClick: () => void organize("headerFooter") },
                { label: "Watermark…", isDisabled: !doc || busy, onClick: () => void organize("watermark") },
                { label: "Background…", isDisabled: !doc || busy, onClick: () => void organize("background") },
              ]}
            />
            <DropdownMenu
              button={{ label: "Form", variant: "ghost" }}
              hasChevron={false}
              menuWidth={300}
              items={[
                { label: "Find fields automatically…", description: "Looks for lines and boxes to fill in", isDisabled: !doc || busy, onClick: () => void form("detect") },
                { type: "divider" },
                { label: "Export form data…", description: "The values alone, as a file", isDisabled: !doc || busy, onClick: () => void form("export") },
                { label: "Import form data…", description: "Fill the form in from a file", isDisabled: !doc || busy, onClick: () => void form("import") },
                { label: "Reset form", description: "Every field back to its default", isDisabled: !doc || busy, onClick: () => void form("reset") },
              ]}
            />
            <DropdownMenu
              button={{ label: "Protect", variant: "ghost" }}
              hasChevron={false}
              menuWidth={320}
              items={[
                { label: "Protect with a password…", description: "And choose what readers may do", isDisabled: !doc || busy, onClick: () => void protect("security") },
                { type: "divider" },
                { label: "Find text to redact…", description: "Words, patterns such as email addresses", isDisabled: !doc || busy, onClick: () => void protect("find") },
                { label: "Mark pages for redaction", description: "The pages selected, or this one", isDisabled: !doc || busy, onClick: () => void protect("pages") },
                { label: "Apply redactions…", description: "Remove what is marked, for good", isDisabled: !doc || busy, onClick: () => void protect("apply") },
                { type: "divider" },
                { label: "Remove hidden information…", description: "Metadata, comments, attachments and more", isDisabled: !doc || busy, onClick: () => void protect("hidden") },
                { type: "divider" },
                { label: "Sign with a certificate…", description: "Drag out where the signature should show", isDisabled: !doc || busy, onClick: () => void sign("sign") },
                { label: "Sign without a visible signature…", description: "Nothing is added to any page", isDisabled: !doc || busy, onClick: () => void sign("invisible") },
                { label: "Show signatures", description: "Who signed, and whether it still holds", isDisabled: !doc, onClick: () => void sign("panel") },
              ]}
            />
            <DropdownMenu
              button={{ label: "Comment", variant: "ghost" }}
              hasChevron={false}
              menuWidth={300}
              items={[
                { label: "   Show comments", isDisabled: !doc, onClick: () => void showComments() },
                {
                  label: "   Your name…",
                  description: review.author ? `Comments you add are signed “${review.author}”` : "Comments you add are not signed yet",
                  onClick: () => void review.askAuthor(),
                },
                { type: "divider" },
                { label: "   Import comments…", description: "From an XFDF or FDF file", isDisabled: !doc || busy, onClick: () => void review.importComments() },
                { label: "   Export comments as XFDF…", isDisabled: !doc || busy, onClick: () => void review.exportComments("xfdf") },
                { label: "   Export comments as FDF…", isDisabled: !doc || busy, onClick: () => void review.exportComments("fdf") },
                { label: "   Save a summary of comments…", isDisabled: !doc || busy, onClick: () => void review.saveSummary() },
                { type: "divider" },
                ...SCALES.map(({ label, scale }) => ({
                  label: ticked(review.scale.unit === scale.unit && Math.abs(review.scale.pointsPerUnit - scale.pointsPerUnit) < 1e-9, `Measure in: ${label.toLowerCase()}`),
                  onClick: () => review.setScale(scale),
                })),
                {
                  label: ticked(!SCALES.some(({ scale }) => review.scale.unit === scale.unit && Math.abs(review.scale.pointsPerUnit - scale.pointsPerUnit) < 1e-9), "Measure to a scale…"),
                  description: "For drawings: what an inch on the page stands for",
                  onClick: () => void review.askScale(),
                },
              ]}
            />
            <DropdownMenu
              button={{ label: "View", variant: "ghost" }}
              hasChevron={false}
              menuWidth={260}
              items={[
                { label: ticked(fit === "page", "Fit page"), endContent: key("Ctrl+0"), isDisabled: !doc, onClick: () => view.fitTo("page") },
                { label: ticked(fit === "width", "Fit width"), endContent: key("Ctrl+2"), isDisabled: !doc, onClick: () => view.fitTo("width") },
                { label: ticked(fit === "none" && Math.abs(zoom - 1) < 0.001, "Actual size"), endContent: key("Ctrl+1"), isDisabled: !doc, onClick: () => view.changeZoom(1) },
                { type: "divider" },
                {
                  label: ticked(pageLayout.continuous, "Scroll through pages"),
                  isDisabled: !doc,
                  onClick: () => view.changeLayout({ ...pageLayout, continuous: true }),
                },
                {
                  label: ticked(!pageLayout.continuous, "One page at a time"),
                  isDisabled: !doc,
                  onClick: () => view.changeLayout({ ...pageLayout, continuous: false }),
                },
                {
                  label: ticked(pageLayout.across === 2, "Two pages side by side"),
                  isDisabled: !doc,
                  onClick: () => view.changeLayout({ ...pageLayout, across: pageLayout.across === 2 ? 1 : 2 }),
                },
                { type: "divider" },
                {
                  label: "   Turn view clockwise",
                  description: "For viewing only; the file is not changed",
                  endContent: key("Ctrl+Shift++"),
                  isDisabled: !doc,
                  onClick: () => view.turnView(1),
                },
                { label: "   Turn view counterclockwise", endContent: key("Ctrl+Shift+-"), isDisabled: !doc, onClick: () => view.turnView(-1) },
                { type: "divider" },
                { label: "   Full screen", endContent: key("F11"), isDisabled: !doc, onClick: () => void fullScreen() },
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
  );
}
