import { useEffect, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { Toolbar } from "@astryxdesign/core/Toolbar";
import type { OpenDoc } from "../app/useDocument";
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
}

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
}: Props) {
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
  );
}
