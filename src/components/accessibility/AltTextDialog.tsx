import { useEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import type { EngineClient } from "../../engine/client";
import type { FigureTag } from "../../engine/types";
import "./accessibility.css";

export interface AltTextDialogProps {
  engine: EngineClient;
  revision: number;
  busy: boolean;
  onSave: (id: number, alt: string) => Promise<boolean>;
  /** Say that a figure is decoration, which takes it out of the tags. */
  onDecoration: (id: number) => Promise<boolean>;
  onClose: () => void;
}

/** Step through the figures, each with its picture, and say what each shows. */
export function AltTextDialog({ engine, revision, busy, onSave, onDecoration, onClose }: AltTextDialogProps) {
  const [figures, setFigures] = useState<FigureTag[] | null>(null);
  const [at, setAt] = useState(0);
  const [text, setText] = useState("");
  const canvas = useRef<HTMLCanvasElement>(null);

  // Read again after each change: naming an element can give it a new id.
  useEffect(() => {
    let stale = false;
    engine.call("figures").then(
      (found) => !stale && setFigures(found),
      () => !stale && setFigures([]),
    );
    return () => {
      stale = true;
    };
  }, [engine, revision]);

  const index = Math.min(at, Math.max(0, (figures?.length ?? 1) - 1));
  const figure = figures?.[index];
  useEffect(() => setText(figure?.alt ?? ""), [figure?.id, figure?.alt]);

  const place = figure?.place;
  const key = place ? `${place.page} ${place.box.join(" ")}` : "";
  useEffect(() => {
    if (!place) return;
    let stale = false;
    const [x0, y0, x1, y1] = place.box;
    const scale = Math.min(2, 480 / Math.max(1, x1 - x0), 300 / Math.max(1, y1 - y0));
    const area = [Math.floor(x0 * scale), Math.floor(y0 * scale), Math.ceil(x1 * scale), Math.ceil(y1 * scale)] as const;
    void engine.call("renderPage", place.page, scale, [...area]).then((drawn) => {
      const element = canvas.current;
      if (stale || !element) return drawn.bitmap?.close();
      element.width = drawn.width;
      element.height = drawn.height;
      const context = element.getContext("2d")!;
      if (drawn.bitmap) {
        context.drawImage(drawn.bitmap, 0, 0);
        drawn.bitmap.close();
      } else context.putImageData(new ImageData(new Uint8ClampedArray(drawn.pixels!), drawn.width, drawn.height), 0, 0);
    });
    return () => {
      stale = true;
    };
  }, [engine, key, revision]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async () => {
    if (!figure) return;
    if (text !== figure.alt && !(await onSave(figure.id, text))) return;
    if (index + 1 >= figures!.length) onClose();
    else setAt(index + 1);
  };

  return (
    <Dialog isOpen purpose="form" width={560} maxHeight="90vh" onOpenChange={(open) => !open && onClose()}>
      <div className="modal-body organize-body">
        <DialogHeader title="Alternate text" />
        {!figures ? (
          <p role="status">Search for figures in progress</p>
        ) : !figure ? (
          <p role="status">This document has no tagged figures.</p>
        ) : (
          <>
            <p role="status">
              Figure {index + 1} of {figures.length}
              {place ? `, on page ${place.page + 1}` : ""}
            </p>
            <div className="a11y-figure">{place ? <canvas ref={canvas} aria-label="The figure" /> : <p>The program cannot find the figure on the page.</p>}</div>
            <label className="a11y-field">
              Description of the figure for a person who cannot see it
              <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} />
            </label>
          </>
        )}
        <div className="modal-buttons">
          {figure && (
            <>
              <span className="push-right">
                <Button label="Mark as decoration" isDisabled={busy} onClick={() => void onDecoration(figure.id)} />
              </span>
              <Button label="Back" isDisabled={index === 0} onClick={() => setAt(index - 1)} />
              <Button variant="primary" label={index + 1 >= figures!.length ? "Save and close" : "Save and next"} isDisabled={busy} onClick={() => void save()} />
            </>
          )}
          <Button label="Close" onClick={onClose} />
        </div>
      </div>
    </Dialog>
  );
}
