import { useEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuDivider, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { Slider } from "@astryxdesign/core/Slider";
import { ToggleButton } from "@astryxdesign/core/ToggleButton";
import type { EngineClient } from "../../engine/client";
import type { DocInfo, ModelInfo, ModelLighting, ModelRenderMode, Rgb } from "../../engine/types";
import type { Vec3 } from "../../model3d/camera";
import type { Scene } from "../../model3d/scene";
import type { ModelViewer } from "../../model3d/viewer";
import type { Dialogs } from "../Dialog";
import "./model3d.css";

/** A model that is live: what the panel beside the pages needs to list its parts and switch them. */
export interface LiveModel {
  model: ModelInfo;
  scene: Scene;
  viewer: ModelViewer;
}

export const RENDER_MODES: [ModelRenderMode, string][] = [
  ["Solid", "Solid"],
  ["Wireframe", "Wireframe"],
  ["Transparent", "Transparent"],
  ["SolidWireframe", "Solid with wireframe"],
  ["Illustration", "Illustration"],
  ["SolidOutline", "Solid with outline"],
  ["Vertices", "Vertices"],
  ["ShadedIllustration", "Shaded, without lighting"],
  ["HiddenWireframe", "Wireframe without hidden lines"],
  ["ShadedWireframe", "Wireframe in color"],
  ["TransparentWireframe", "Transparent with wireframe"],
  ["ShadedVertices", "Vertices in color"],
  ["BoundingBox", "Box around the model"],
  ["TransparentBoundingBox", "Transparent box"],
  ["TransparentBoundingBoxOutline", "Transparent box with outline"],
];
export const LIGHTINGS: [ModelLighting, string][] = [
  ["Headlamp", "Headlamp"],
  ["White", "White lights"],
  ["Day", "Day"],
  ["Night", "Night"],
  ["CAD", "CAD"],
  ["None", "No lights"],
  ["Hard", "Hard"],
  ["Primary", "Primary colors"],
  ["Blue", "Blue"],
  ["Red", "Red"],
  ["Cube", "Cube"],
  ["Artwork", "The model's own lights"],
];
const BACKGROUNDS: [Rgb, string][] = [
  [[1, 1, 1], "White"],
  [[0.9, 0.92, 0.95], "Light gray"],
  [[0.45, 0.5, 0.56], "Gray"],
  [[0.12, 0.13, 0.15], "Dark"],
  [[0, 0, 0], "Black"],
  [[0.75, 0.86, 1], "Sky blue"],
];
const AXES = ["X", "Y", "Z"];
const same = (a: Rgb, b: Rgb) => a.every((v, i) => Math.abs(v - b[i]) < 0.01);

/** A length in the model's own units, to four figures. */
export const lengthText = (value: number) => (value === 0 ? "0" : Number(value.toPrecision(4)).toString());

interface Props {
  engine: EngineClient;
  model: ModelInfo;
  /** CSS pixels to a point, and the quarter turns clockwise the page is shown at. */
  scale: number;
  turn: number;
  dialogs: Dialogs;
  /** Run a change to the document, taking on its new state; false when it failed (the banner then says why). */
  change: (task: () => Promise<DocInfo>) => Promise<boolean>;
  onClose: () => void;
  onLive: (live: LiveModel | null) => void;
  onShowParts: () => void;
}

/** A live model: the canvas it is drawn on, in the place its picture had on the page, and the bar of tools over it. */
export function ModelStage({ engine, model, scale, turn, dialogs, change, onClose, onLive, onShowParts }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [viewer, setViewer] = useState<ModelViewer | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  /** Bumped when the viewer says something on show has changed. */
  const [, setTick] = useState(0);
  /** The saved view last picked, by its place in the list. */
  const [picked, setPicked] = useState(model.defaultView);
  const [measuring, setMeasuring] = useState(false);
  const [points, setPoints] = useState<Vec3[]>([]);
  const width = (model.bounds[2] - model.bounds[0]) * scale;
  const height = (model.bounds[3] - model.bounds[1]) * scale;
  const pointsSize = useRef({ width: 1, height: 1 });
  pointsSize.current = { width: model.bounds[2] - model.bounds[0], height: model.bounds[3] - model.bounds[1] };
  const first = useRef(model.views[model.defaultView]);

  useEffect(() => {
    let made: ModelViewer | null = null;
    let stale = false;
    void (async () => {
      try {
        const [scene, { ModelViewer: Viewer }] = await Promise.all([engine.call("modelScene", model.page, model.id), import("../../model3d/viewer")]);
        if (stale || !canvas.current) return;
        try {
          made = new Viewer(canvas.current, scene);
        } catch {
          throw new Error("The program cannot show 3D models here. The browser did not give a WebGL canvas.");
        }
        if (first.current) made.setView(first.current);
        made.onChange = () => setTick((n) => n + 1);
        if (import.meta.env.DEV) (canvas.current as unknown as { viewer?: ModelViewer }).viewer = made;
        setViewer(made);
        onLive({ model, scene, viewer: made });
      } catch (err) {
        if (!stale) setFailure(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      stale = true;
      made?.dispose();
      onLive(null);
    };
  }, [engine, model.page, model.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!viewer) return;
    viewer.turn = turn;
    viewer.resize(width, height, window.devicePixelRatio || 1, pointsSize.current.width, pointsSize.current.height);
  }, [viewer, width, height, turn]);

  useEffect(() => {
    if (!viewer) return;
    viewer.picking = measuring;
    viewer.onPick = (hit) => {
      if (!hit) return;
      setPoints((before) => (before.length === 1 ? [before[0], hit.point] : [hit.point]));
    };
    if (!measuring) setPoints([]);
  }, [viewer, measuring]);
  useEffect(() => viewer?.setMeasure(points), [viewer, points]);

  const saveView = async () => {
    if (!viewer) return;
    const name = await dialogs.askText({ title: "Save this view", message: "The view keeps the camera, the rendering mode and the lights. It also keeps the background, the cross section and the hidden parts.", label: "Name", initial: `View ${model.views.length + 1}` });
    if (!name?.trim()) return;
    if (await change(() => engine.call("addModelView", model.page, model.id, viewer.view(name.trim())))) setPicked(model.views.length);
  };
  const renameView = async () => {
    const view = model.views[picked];
    if (!view) return;
    const name = await dialogs.askText({ title: "Rename view", message: "", label: "Name", initial: view.name });
    if (name?.trim()) await change(() => engine.call("renameModelView", model.page, model.id, picked, name.trim()));
  };
  const deleteView = async () => {
    const view = model.views[picked];
    if (!view) return;
    const answer = await dialogs.choose({ title: "Delete view", message: `Delete the view "${view.name}"?`, buttons: [{ id: "delete", label: "Delete", kind: "destructive" }, { id: "cancel", label: "Cancel" }] });
    if (answer === "delete" && (await change(() => engine.call("deleteModelView", model.page, model.id, picked)))) setPicked(-1);
  };

  const section = viewer?.section ?? null;
  const distance = points.length === 2 ? Math.hypot(points[1][0] - points[0][0], points[1][1] - points[0][1], points[1][2] - points[0][2]) : null;

  return (
    <div className="model-stage" data-testid="model-stage">
      <div className="model-clip">
        <div className="model-turned" style={{ width, height, marginLeft: -width / 2, marginTop: -height / 2, transform: turn ? `rotate(${turn * 90}deg)` : undefined }}>
          <canvas ref={canvas} className={`model-canvas${measuring ? " model-picking" : ""}`} aria-label={`3D model ${model.name}. Drag to rotate it. Hold Shift and drag to move it. Scroll to zoom.`} />
        </div>
      </div>
      {failure ? (
        <div className="model-note" role="alert">
          <p>{failure}</p>
          <Button size="sm" label="Close" onClick={onClose} />
        </div>
      ) : !viewer ? (
        <div className="model-note" role="status">
          <p>The program loads the 3D model…</p>
        </div>
      ) : (
        <div className="model-bar" role="toolbar" aria-label="3D model">
          <DropdownMenu button={{ label: "Views", size: "sm", variant: "ghost" }} menuWidth={240}>
            {model.views.map((view, i) => (
              <DropdownMenuCheckboxItem
                key={i}
                label={i === model.defaultView ? `${view.name} (shown first)` : view.name}
                value={i === picked}
                onChange={() => {
                  viewer.setView(view);
                  setPicked(i);
                }}
              />
            ))}
            {model.views.length > 0 && <DropdownMenuDivider />}
            <DropdownMenuItem label="Save this view…" onClick={() => void saveView()} />
            <DropdownMenuItem label="Rename the selected view…" isDisabled={!model.views[picked]} onClick={() => void renameView()} />
            <DropdownMenuItem label="Show the selected view first" isDisabled={!model.views[picked] || picked === model.defaultView} onClick={() => void change(() => engine.call("setDefaultModelView", model.page, model.id, picked))} />
            <DropdownMenuItem label="Delete the selected view…" isDisabled={!model.views[picked]} onClick={() => void deleteView()} />
          </DropdownMenu>
          <DropdownMenu button={{ label: "Rendering mode", size: "sm", variant: "ghost" }} menuWidth={260}>
            {RENDER_MODES.map(([mode, label]) => (
              <DropdownMenuCheckboxItem key={mode} label={label} value={viewer.renderMode === mode} onChange={() => viewer.setRenderMode(mode)} />
            ))}
          </DropdownMenu>
          <DropdownMenu button={{ label: "Lights", size: "sm", variant: "ghost" }} menuWidth={220}>
            {LIGHTINGS.map(([scheme, label]) => (
              <DropdownMenuCheckboxItem key={scheme} label={label} value={viewer.lighting === scheme} onChange={() => viewer.setLighting(scheme)} />
            ))}
          </DropdownMenu>
          <DropdownMenu button={{ label: "Background", size: "sm", variant: "ghost" }} menuWidth={180}>
            {BACKGROUNDS.map(([rgb, label]) => (
              <DropdownMenuCheckboxItem key={label} label={label} value={same(viewer.background, rgb)} onChange={() => viewer.setBackground(rgb)} />
            ))}
          </DropdownMenu>
          <DropdownMenu button={{ label: "Section", size: "sm", variant: "ghost" }} menuWidth={200}>
            <DropdownMenuCheckboxItem label="No cross section" value={!section} onChange={() => viewer.setSection(null)} />
            {AXES.map((axis, i) => (
              <DropdownMenuCheckboxItem key={axis} label={`Cut across ${axis}`} value={section?.axis === i} onChange={() => viewer.setSection({ axis: i, offset: section?.offset ?? 0.5, flipped: section?.flipped ?? false })} />
            ))}
          </DropdownMenu>
          <ToggleButton label="Perspective" size="sm" isPressed={viewer.perspective} onPressedChange={(on) => viewer.setPerspective(on)} />
          <ToggleButton label="Measure" size="sm" isPressed={measuring} onPressedChange={setMeasuring} />
          <Button label="Fit" size="sm" variant="ghost" tooltip="Show the whole model" onClick={() => viewer.fit()} />
          <Button label="Parts" size="sm" variant="ghost" tooltip="Show the list of parts next to the pages" onClick={onShowParts} />
          <span className="model-gap" />
          <Button label="Close" size="sm" variant="ghost" tooltip="Close the 3D model and show its image" onClick={onClose} />
          {section && (
            <div className="model-bar-row">
              <div className="model-slider">
                <Slider
                  label={`Position of the cut along ${AXES[section.axis]}`}
                  isLabelHidden
                  min={0}
                  max={100}
                  step={1}
                  value={Math.round(section.offset * 100)}
                  onChange={(percent: number) => viewer.setSection({ ...section, offset: percent / 100 })}
                  valueDisplay="none"
                />
              </div>
              <ToggleButton label="Flip" size="sm" isPressed={section.flipped} onPressedChange={(flipped) => viewer.setSection({ ...section, flipped })} />
            </div>
          )}
          {measuring && (
            <div className="model-bar-row model-readout" role="status" data-testid="model-measure">
              {distance !== null ? `Distance: ${lengthText(distance)} (in the model's units)` : points.length === 1 ? "Click the second point." : "Click two points on the model. A click near a corner selects the corner."}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
