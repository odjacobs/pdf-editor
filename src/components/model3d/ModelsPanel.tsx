import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import type { EngineClient } from "../../engine/client";
import type { ModelInfo } from "../../engine/types";
import { messageOf, useLoaded } from "../panels/useLoaded";
import "../panels/panels.css";
import type { LiveModel } from "./ModelStage";
import "./model3d.css";

/** A file's size in words. */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
const FORMATS: Record<ModelInfo["format"], string> = { U3D: "U3D", PRC: "PRC", other: "unknown type" };
/** More parts than this are not listed one by one: the list would be too long to use. */
const MOST_ROWS = 2000;

interface Props {
  engine: EngineClient;
  revision: number;
  /** The model that is live, if one is. */
  live: LiveModel | null;
  onGoTo: (model: ModelInfo) => void;
}

/** The document's 3D models, and the parts of the one that is live. */
export function ModelsPanel({ engine, revision, live, onGoTo }: Props) {
  const { data, error } = useLoaded(engine, (e) => e.call("documentModels"), revision);
  /** Bumped after the tree's own changes, so that its ticks are read again. */
  const [, setTick] = useState(0);
  const again = () => setTick((n) => n + 1);

  if (error) {
    return (
      <p className="panel-note panel-error" role="alert">
        The program cannot list the 3D models: {messageOf(error)}
      </p>
    );
  }
  if (!data) return <p className="panel-note" role="status">The program reads the 3D models…</p>;
  if (!data.length) return <p className="panel-note">This document has no 3D models. To add one, select Tools &gt; Add a 3D model.</p>;

  const depths: number[] = [];
  live?.scene.nodes.forEach((node, i) => (depths[i] = node.parent >= 0 ? depths[node.parent] + 1 : 0));
  const shown = live?.viewer.visibility ?? [];
  const chosen = live?.viewer.selection ?? -1;

  return (
    <div className="panel-scroll model-panel">
      <ul className="panel-list" aria-label="3D models">
        {data.map((model) => (
          <li key={`${model.page}-${model.id}`}>
            <button type="button" className={`model-row${live?.model.id === model.id && live.model.page === model.page ? " model-live" : ""}`} onClick={() => onGoTo(model)}>
              <span className="model-row-text">
                <span className="panel-title">{model.name}</span>
                <span className="panel-detail">
                  Page {model.page + 1} · {FORMATS[model.format]} · {sizeText(model.size)}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {live && (
        <>
          <h3 className="panel-heading">Parts of {live.model.name}</h3>
          <div className="panel-tools">
            <Button
              size="sm"
              variant="ghost"
              label="Show only the selected part"
              isDisabled={chosen < 0}
              onClick={() => {
                live.viewer.isolate(chosen);
                again();
              }}
            />
            <Button
              size="sm"
              variant="ghost"
              label="Show all"
              onClick={() => {
                live.viewer.isolate(-1);
                again();
              }}
            />
          </div>
          <ul className="model-tree" aria-label="Parts">
            {live.scene.nodes.slice(0, MOST_ROWS).map((node, i) => (
              <li key={i} className={`model-node${i === chosen ? " model-chosen" : ""}${shown[i] ? "" : " model-off"}`} style={{ paddingLeft: 8 + Math.min(depths[i], 12) * 14 }}>
                <input
                  type="checkbox"
                  aria-label={`Show ${node.name || "part"}`}
                  checked={!!shown[i]}
                  onChange={(e) => {
                    live.viewer.setNodeVisible(i, e.target.checked);
                    again();
                  }}
                />
                <button
                  type="button"
                  className="model-node-name"
                  aria-pressed={i === chosen}
                  onClick={() => {
                    live.viewer.select(i === chosen ? -1 : i);
                    again();
                  }}
                >
                  {node.name || (node.kind === "model" ? "Part" : node.kind === "light" ? "Light" : node.kind === "view" ? "Camera" : "Group")}
                </button>
              </li>
            ))}
          </ul>
          {live.scene.nodes.length > MOST_ROWS && <p className="panel-note">The list shows the first {MOST_ROWS} of {live.scene.nodes.length} parts.</p>}
          {live.scene.notes.map((note) => (
            <p key={note} className="panel-note">
              {note}
            </p>
          ))}
        </>
      )}
    </div>
  );
}
