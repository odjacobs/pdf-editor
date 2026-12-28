import { useEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { describe, placeOf } from "../../engine/compare-summary";
import type { CompareChange } from "../../engine/compare-types";
import type { EngineClient } from "../../engine/client";
import { CompareMarks, isOnPage, type Side } from "./marks";
import "./compare.css";

/** Pixels per point the pages are drawn at; they are shown to fit. */
const SCALE = 1.5;

interface PageProps {
  engine: EngineClient;
  side: Side;
  of: "open" | "other";
  page: number | null;
  changes: CompareChange[];
  selected: number;
}

function SidePage({ engine, side, of, page, changes, selected }: PageProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [drawn, setDrawn] = useState<{ page: number; width: number; height: number } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let stale = false;
    setFailed(false);
    if (page === null) return;
    engine.call("comparePicture", of, page, SCALE).then(
      (picture) => {
        const el = canvas.current;
        if (stale || !el) return;
        el.width = picture.width;
        el.height = picture.height;
        el.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(picture.pixels), picture.width, picture.height), 0, 0);
        setDrawn({ page, width: picture.width / SCALE, height: picture.height / SCALE });
      },
      () => !stale && setFailed(true),
    );
    return () => {
      stale = true;
    };
  }, [engine, of, page]);

  const title = side === "old" ? "Old" : "New";
  return (
    <figure className="compare-side" aria-label={`${title} version`}>
      <figcaption>{page === null ? `${title}: no page` : `${title}: page ${page + 1}`}</figcaption>
      {failed && <p className="compare-warning">The program cannot show this page.</p>}
      {page !== null && (
        <div className="compare-sheet">
          <canvas ref={canvas} />
          {drawn?.page === page && <CompareMarks changes={changes.filter((c) => isOnPage(c, side, page))} side={side} selected={selected} page={drawn} />}
        </div>
      )}
    </figure>
  );
}

export interface SideBySideProps {
  engine: EngineClient;
  openIs: "old" | "new";
  /** The changes being stepped through, and the one on show. */
  changes: CompareChange[];
  change: CompareChange;
  onSelect: (change: CompareChange) => void;
  onClose: () => void;
}

/** The old and new pages of one difference next to each other, both marked. */
export function SideBySide({ engine, openIs, changes, change, onSelect, onClose }: SideBySideProps) {
  const at = changes.findIndex((c) => c.id === change.id);
  const step = (by: number) => onSelect(changes[(Math.max(at, 0) + by + changes.length) % changes.length]);
  const of = (side: Side) => (side === openIs ? "open" : "other");
  return (
    <Dialog isOpen purpose="info" width={1100} maxHeight="92vh" onOpenChange={(open) => !open && onClose()}>
      <div className="modal-body compare-sides">
        <DialogHeader title="Side by side" />
        <p className="compare-summary" role="status">
          {at + 1} of {changes.length}. {placeOf(change)}: {describe(change)}
        </p>
        <div className="compare-pages">
          <SidePage engine={engine} side="old" of={of("old")} page={change.oldPage} changes={changes} selected={change.id} />
          <SidePage engine={engine} side="new" of={of("new")} page={change.newPage} changes={changes} selected={change.id} />
        </div>
        <div className="modal-buttons">
          <Button label="Previous" onClick={() => step(-1)} />
          <Button label="Next" onClick={() => step(1)} />
          <Button variant="primary" label="Close" onClick={onClose} />
        </div>
      </div>
    </Dialog>
  );
}
