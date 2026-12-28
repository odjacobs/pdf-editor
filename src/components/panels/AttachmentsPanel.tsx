import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import type { EngineClient } from "../../engine/client";
import type { AttachmentInfo } from "../../engine/types";
import { formatDate, formatSize } from "./format";
import { messageOf, useLoaded } from "./useLoaded";
import "./panels.css";

/**
 * The name to suggest when saving. It comes from the document, so anything
 * that could point at another folder or disguise the file's type is dropped.
 */
function safeName(name: string): string {
  const base = name.split(/[\\/]/).pop()!;
  return base.replace(/[\p{Cc}\p{Cf}<>:"|?*]/gu, "").trim().replace(/^\.+$/, "") || "attachment";
}

interface Props {
  engine: EngineClient;
  /** Changes whenever the document does: the list is then read again. */
  revision: number;
  /** Write one attachment to disk. May return a promise; the row stays busy until it settles. */
  onSave: (name: string, bytes: Uint8Array) => unknown;
}

/** The files carried inside the document. They can be saved, never opened from here. */
export function AttachmentsPanel({ engine, revision, onSave }: Props) {
  const { data, error } = useLoaded(engine, (e) => e.call("attachments"), revision);

  if (error) {
    return (
      <p className="panel-note panel-error" role="alert">
        The program cannot read the attachments: {error}
      </p>
    );
  }
  if (!data) return <p className="panel-note" role="status">The program reads the attachments…</p>;
  if (!data.length) return <p className="panel-note">This document has no attachments.</p>;

  return (
    <div className="panel-scroll">
      <ul className="panel-list" aria-label="Attachments">
        {data.map((file) => (
          <AttachmentRow key={file.id} engine={engine} file={file} onSave={onSave} />
        ))}
      </ul>
    </div>
  );
}

function AttachmentRow({ engine, file, onSave }: { engine: EngineClient; file: AttachmentInfo; onSave: Props["onSave"] }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const details = [
    file.size === null ? "Unknown size" : formatSize(file.size),
    formatDate(file.modified),
    file.page !== null && `page ${file.page + 1}`,
  ].filter(Boolean);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const bytes = await engine.call("attachmentBytes", file.id);
      await onSave(safeName(file.name), bytes);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="panel-file">
      <div className="panel-file-text">
        <span className="panel-title" title={file.name}>
          {file.name}
        </span>
        <span className="panel-detail">{details.join(" · ")}</span>
        {file.description && (
          <span className="panel-detail panel-title" title={file.description}>
            {file.description}
          </span>
        )}
      </div>
      <Button size="sm" label="Save" aria-label={`Save ${file.name}`} isLoading={busy} onClick={() => void save()} />
      {error && (
        <p className="panel-error panel-file-error" role="alert">
          The program did not save the file: {error}
        </p>
      )}
    </li>
  );
}
