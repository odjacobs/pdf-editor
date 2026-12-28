import { useEffect, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { DropdownMenu, DropdownMenuCheckboxItem } from "@astryxdesign/core/DropdownMenu";
import type { EngineClient } from "../../engine/client";
import type { PortfolioFile, PortfolioInfo, PortfolioSort } from "../../engine/types";
import { formatSize } from "../panels/format";
import { cellText, folderChain, isPdf, sortFiles } from "./portfolio";
import "./portfolio.css";

/** What is picked out in the list: files by id, folders by number. */
export interface Picked {
  files: string[];
  folders: number[];
}

export const NOTHING: Picked = { files: [], folders: [] };

/** What the panel asks to have done. Folders given as targets are by id, null for the top. */
export interface PortfolioActions {
  addFiles(folder: number | null, dropped?: File[]): void;
  newFolder(parent: number | null): void;
  open(file: PortfolioFile): void;
  rename(picked: Picked): void;
  details(file: PortfolioFile): void;
  replace(file: PortfolioFile): void;
  first(file: PortfolioFile | null): void;
  move(picked: Picked): void;
  remove(picked: Picked): void;
  extract(picked: Picked): void;
  extractAll(): void;
  columns(): void;
  make(): void;
}

interface Props {
  engine: EngineClient;
  info: PortfolioInfo | null;
  revision: number;
  busy: boolean;
  /** The folder on show. */
  folder: number | null;
  onFolder: (folder: number | null) => void;
  actions: PortfolioActions;
  /** Whether a first document is opened in a tab by itself, and the choosing of it. */
  openFirst: boolean;
  onOpenFirst: (on: boolean) => void;
}

/** The files and folders of a portfolio, as rows with columns or as tiles. */
export function PortfolioPanel({ engine, info, revision, busy, folder, onFolder, actions, openFirst, onOpenFirst }: Props) {
  const [picked, setPicked] = useState<Picked>(NOTHING);
  /** How the user has sorted or laid out the list, over what the document asks for. */
  const [sortChoice, setSort] = useState<PortfolioSort | null>(null);
  const [layout, setLayout] = useState<"details" | "tiles" | null>(null);
  const [over, setOver] = useState(false);
  // Ids stand for files only until the next change.
  useEffect(() => setPicked(NOTHING), [revision, folder]);

  if (!info) return <p className="portfolio-note" role="status">The program reads the files…</p>;
  if (!info.isPortfolio) {
    return (
      <div className="portfolio">
        <p className="portfolio-note">This document is not a portfolio.</p>
        <div className="portfolio-tools">
          <Button size="sm" label="Convert to a portfolio" isDisabled={busy} onClick={actions.make} />
        </div>
      </div>
    );
  }

  const first = info.files.find((f) => f.id === info.initial && isPdf(f));
  const view = layout ?? (info.view === "tiles" ? "tiles" : "details");
  const columns = info.schema.filter((f) => f.visible);
  // The name is how a file is known, so it leads even when the document has no column for it.
  const shown = columns.some((f) => f.kind === "fileName") ? columns : [{ key: " name", name: "Name", kind: "fileName" as const, visible: true, editable: true }, ...columns];
  const sort = sortChoice ? [sortChoice] : info.sort;
  const folders = info.folders.filter((f) => f.parent === folder).sort((a, b) => a.name.localeCompare(b.name));
  const files = sortFiles(info.files.filter((f) => f.folder === folder), shown.concat(info.schema), sort);
  const one = picked.files.length === 1 && !picked.folders.length ? info.files.find((f) => f.id === picked.files[0]) : undefined;
  const count = picked.files.length + picked.folders.length;

  const pick = (e: React.MouseEvent, kind: "files" | "folders", id: string | number) => {
    const many = e.ctrlKey || e.metaKey || e.shiftKey;
    setPicked((was) => {
      const list = was[kind] as (string | number)[];
      const next = many ? (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]) : [id];
      return { ...(many ? was : NOTHING), [kind]: next };
    });
  };
  const rowProps = (kind: "files" | "folders", id: string | number, open: () => void) => ({
    tabIndex: 0,
    "aria-selected": (picked[kind] as (string | number)[]).includes(id),
    onClick: (e: React.MouseEvent) => pick(e, kind, id),
    onDoubleClick: open,
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key === "Enter") open();
      else if (e.key === " ") {
        e.preventDefault();
        setPicked({ ...NOTHING, [kind]: [id] });
      } else if (e.key === "Delete" && !busy) actions.remove(picked);
      else return;
      e.stopPropagation();
    },
  });

  const drop = (e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    // Otherwise the window would open what was dropped.
    e.stopPropagation();
    setOver(false);
    const dropped = [...e.dataTransfer.files];
    if (dropped.length && !busy) actions.addFiles(folder, dropped);
  };

  return (
    <div className="portfolio">
      <div className="portfolio-tools">
        <Button size="sm" label="Add files…" isDisabled={busy} onClick={() => actions.addFiles(folder)} />
        <Button size="sm" label="New folder…" isDisabled={busy} onClick={() => actions.newFolder(folder)} />
        <Button size="sm" label="Extract all…" isDisabled={busy || !info.files.length} onClick={actions.extractAll} />
        <Button size="sm" label="Columns…" isDisabled={busy} onClick={actions.columns} />
        <Button size="sm" label={view === "details" ? "Show tiles" : "Show details"} onClick={() => setLayout(view === "details" ? "tiles" : "details")} />
        <DropdownMenu button={{ label: "Options", size: "sm", variant: "ghost" }} menuWidth={260}>
          <DropdownMenuCheckboxItem label="Open the first document automatically" value={openFirst} onChange={onOpenFirst} />
        </DropdownMenu>
      </div>
      {first && (
        <div className="portfolio-opens" role="group" aria-label="Opens first">
          <span>
            Opens first: <b>{first.name}</b>
          </span>
          <Button size="sm" label="Open" onClick={() => actions.open(first)} />
        </div>
      )}
      <nav className="portfolio-path" aria-label="Folder">
        {[null, ...folderChain(info.folders, folder)].map((f, i, all) => (
          <span key={f?.id ?? "top"}>
            {i > 0 && "/ "}
            <button type="button" aria-current={i === all.length - 1 ? "location" : undefined} onClick={() => onFolder(f?.id ?? null)}>
              {f ? f.name : "All files"}
            </button>
          </span>
        ))}
      </nav>
      <div
        className={over ? "portfolio-list portfolio-over" : "portfolio-list"}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={drop}
      >
        {view === "details" ? (
          <table className="portfolio-table" aria-label="Files">
            <thead>
              <tr>
                {shown.map((column) => {
                  const by = sort[0]?.key === column.key ? sort[0] : null;
                  return (
                    <th key={column.key} aria-sort={by ? (by.ascending ? "ascending" : "descending") : undefined}>
                      <button type="button" onClick={() => setSort({ key: column.key, ascending: by ? !by.ascending : true })}>
                        {column.name}
                        {by ? (by.ascending ? " ▲" : " ▼") : ""}
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {folders.map((f) => (
                <tr key={`folder ${f.id}`} {...rowProps("folders", f.id, () => onFolder(f.id))}>
                  {shown.map((column) => (
                    <td key={column.key}>{column.kind === "fileName" ? `${f.name}/` : column.kind === "description" ? f.description : ""}</td>
                  ))}
                </tr>
              ))}
              {files.map((file) => (
                <tr key={file.id} {...rowProps("files", file.id, () => actions.open(file))}>
                  {shown.map((column) => (
                    <td key={column.key} title={cellText(file, column)}>
                      {cellText(file, column)}
                      {column.kind === "fileName" && info.initial === file.id && <span className="portfolio-first">shown first</span>}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <ul className="portfolio-tiles" aria-label="Files">
            {folders.map((f) => (
              <li key={`folder ${f.id}`} className="portfolio-tile" {...rowProps("folders", f.id, () => onFolder(f.id))}>
                <span className="portfolio-icon">Folder</span>
                <span>{f.name}</span>
              </li>
            ))}
            {files.map((file) => (
              <li key={file.id} className="portfolio-tile" {...rowProps("files", file.id, () => actions.open(file))}>
                <Icon engine={engine} file={file} revision={revision} />
                <span>{file.name}</span>
                <span className="portfolio-detail">{file.size === null ? "" : formatSize(file.size)}</span>
              </li>
            ))}
          </ul>
        )}
        {!files.length && !folders.length && <p className="portfolio-note">There are no files here. Add files, or drop them here.</p>}
      </div>
      {count > 0 && (
        <div className="portfolio-selection" role="group" aria-label="Selected">
          <span>{one ? one.name : `${count} selected`}</span>
          {one && <Button size="sm" label="Open" onClick={() => actions.open(one)} />}
          {count === 1 && <Button size="sm" label="Rename…" isDisabled={busy} onClick={() => actions.rename(picked)} />}
          {one && <Button size="sm" label="Details…" isDisabled={busy} onClick={() => actions.details(one)} />}
          <Button size="sm" label="Move to…" isDisabled={busy || !info.folders.length} onClick={() => actions.move(picked)} />
          {one && <Button size="sm" label="Replace content…" isDisabled={busy} onClick={() => actions.replace(one)} />}
          {one && <Button size="sm" label={info.initial === one.id ? "Do not show first" : "Show first"} isDisabled={busy} onClick={() => actions.first(info.initial === one.id ? null : one)} />}
          <Button size="sm" label="Extract…" isDisabled={busy} onClick={() => actions.extract(picked)} />
          <Button size="sm" label="Delete" isDisabled={busy} onClick={() => actions.remove(picked)} />
        </div>
      )}
    </div>
  );
}

/** A file's own thumbnail when it has one, and otherwise its kind. */
function Icon({ engine, file, revision }: { engine: EngineClient; file: PortfolioFile; revision: number }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!file.hasThumbnail) return;
    let made: string | null = null;
    let stale = false;
    engine.call("portfolioThumbnail", file.id).then(
      (png) => {
        if (stale || !png) return;
        made = URL.createObjectURL(new Blob([png as Uint8Array<ArrayBuffer>], { type: "image/png" }));
        setUrl(made);
      },
      () => {},
    );
    return () => {
      stale = true;
      if (made) URL.revokeObjectURL(made);
      setUrl(null);
    };
  }, [engine, file.id, file.hasThumbnail, revision]);
  const kind = file.name.includes(".") ? file.name.slice(file.name.lastIndexOf(".") + 1).slice(0, 4) : "file";
  return <span className="portfolio-icon">{url ? <img src={url} alt="" /> : kind}</span>;
}
