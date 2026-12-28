import { useEffect, useState } from "react";
import type { EngineClient } from "../../engine/client";
import type { DocInfo, ModelInfo, PageInfo, Rect } from "../../engine/types";
import type { Dialogs } from "../Dialog";
import { ModelStage, type LiveModel } from "./ModelStage";
import "./model3d.css";

/** A box on the page as it lies on a page shown turned by quarter turns clockwise. */
export function turnedBox([x0, y0, x1, y1]: Rect, page: PageInfo, turn: number): Rect {
  if (turn === 1) return [page.height - y1, x0, page.height - y0, x1];
  if (turn === 2) return [page.width - x1, page.height - y1, page.width - x0, page.height - y0];
  if (turn === 3) return [y0, page.width - x1, y1, page.width - x0];
  return [x0, y0, x1, y1];
}

interface Props {
  engine: EngineClient;
  index: number;
  page: PageInfo;
  revision: number;
  scale: number;
  turn: number;
  visible: boolean;
  /** The model that is live, when it is on this page. */
  live: number | null;
  dialogs: Dialogs;
  change: (task: () => Promise<DocInfo>) => Promise<boolean>;
  onStart: (id: number) => void;
  onClose: () => void;
  onLive: (live: LiveModel | null) => void;
  onShowParts: () => void;
}

/** A page's 3D models: over each, a button that turns it on, or the live model itself. */
export function ModelLayer({ engine, index, page, revision, scale, turn, visible, live, dialogs, change, onStart, onClose, onLive, onShowParts }: Props) {
  const [models, setModels] = useState<ModelInfo[]>([]);

  useEffect(() => {
    if (!visible) return;
    let stale = false;
    engine.call("pageModels", index).then(
      (found) => !stale && setModels(found),
      () => !stale && setModels([]),
    );
    return () => {
      stale = true;
    };
  }, [engine, index, revision, visible]);

  // A model scrolled out of sight, or no longer on the page, is turned off: its place on the graphics card is given back.
  const gone = live !== null && (!visible || (models.length > 0 && !models.some((m) => m.id === live)));
  useEffect(() => {
    if (gone) onClose();
  }, [gone]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!visible || !models.length) return null;
  return (
    <div className="model-layer">
      {models.map((model) => {
        const [x0, y0, x1, y1] = turnedBox(model.bounds, page, turn);
        return (
          <div key={model.id} className="model-box" style={{ left: x0 * scale, top: y0 * scale, width: (x1 - x0) * scale, height: (y1 - y0) * scale }}>
            {live === model.id ? (
              <ModelStage engine={engine} model={model} scale={scale} turn={turn} dialogs={dialogs} change={change} onClose={onClose} onLive={onLive} onShowParts={onShowParts} />
            ) : (
              <button type="button" className="model-start" title={`Show the model ${model.name} in 3D`} onClick={() => onStart(model.id)}>
                Show in 3D
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
