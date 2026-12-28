import { useCallback, useEffect, useState } from "react";
import { ModelLayer } from "../components/model3d/ModelLayer";
import { ModelsPanel } from "../components/model3d/ModelsPanel";
import type { LiveModel } from "../components/model3d/ModelStage";
import type { DocInfo, Rect } from "../engine/types";
import { pickAnyFile } from "../platform/files";
import type { Feature, FeatureArgs } from "./feature";

const PANEL = "models";
/** What the reader says of a PRC model it cannot draw; such a model can still be added, for other programs to show. */
const UNREADABLE = "that the program cannot read";

/** The kind of model a file is, by how it starts; null for anything else. */
export function modelKind(bytes: Uint8Array): "U3D" | "PRC" | null {
  const start = String.fromCharCode(...bytes.subarray(0, 4));
  return start === "U3D\0" ? "U3D" : start.startsWith("PRC") ? "PRC" : null;
}

/** Where a new model goes: in the middle of the page, four units wide to three tall, as large as the page allows up to 400 points. */
export function placeOnPage(page: { width: number; height: number }): Rect {
  const width = Math.max(24, Math.min(400, page.width - 72, ((page.height - 72) * 4) / 3));
  const height = (width * 3) / 4;
  const left = (page.width - width) / 2;
  const top = (page.height - height) / 2;
  return [left, top, left + width, top + height];
}

/** 3D models: viewing a document's U3D and PRC models, and adding new ones. */
export function useModels({ engine, dialogs, doc, busy, run, applyInfo, current, goTo, showPanel }: FeatureArgs): Feature {
  /** The model that is turned on: one at a time, so that one page of models does not take a graphics context each. */
  const [live, setLive] = useState<{ page: number; id: number } | null>(null);
  const [stage, setStage] = useState<LiveModel | null>(null);
  /** Bumped when the live model's viewer says something on show has changed. */
  const [, setTick] = useState(0);

  // Another document, or none: nothing of the last one stays on.
  useEffect(() => {
    setLive(null);
    setStage(null);
  }, [engine]);

  const close = useCallback(() => setLive(null), []);
  const onLive = useCallback((made: LiveModel | null) => {
    setStage(made);
    if (made) {
      const told = made.viewer.onChange;
      made.viewer.onChange = () => {
        told?.();
        setTick((n) => n + 1);
      };
    }
  }, []);

  const change = async (task: () => Promise<DocInfo>) =>
    run(async () => {
      applyInfo(await task(), { keepAnnotation: true });
    });

  /** A picture of a model for the page to show while it is off, from the viewer's first look at it; nothing when 3D drawing cannot be started. */
  const posterOf = async (format: "U3D" | "PRC", bytes: Uint8Array, bounds: Rect): Promise<Uint8Array | undefined> => {
    const [scene, { ModelViewer }] = await Promise.all([engine.call("readModelFile", format, bytes), import("../model3d/viewer")]);
    const canvas = document.createElement("canvas");
    let viewer: InstanceType<typeof ModelViewer>;
    try {
      viewer = new ModelViewer(canvas, scene);
    } catch {
      return undefined;
    }
    try {
      const [width, height] = [bounds[2] - bounds[0], bounds[3] - bounds[1]];
      viewer.resize(width * 2, height * 2, 1, width, height);
      await viewer.settled();
      return await viewer.snapshot();
    } finally {
      viewer.dispose();
    }
  };

  const add = async () => {
    if (!doc) return;
    const file = await pickAnyFile(".u3d,.prc");
    if (!file) return;
    await run(async () => {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const format = modelKind(bytes);
      if (!format) throw new Error(`${file.name} is not a U3D or PRC model.`);
      const bounds = placeOnPage(doc.pages[current]);
      let poster: Uint8Array | undefined;
      try {
        poster = await posterOf(format, bytes, bounds);
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        if (format !== "PRC" || !why.includes(UNREADABLE)) throw err;
        const answer = await dialogs.choose({
          title: "Add a 3D model",
          message: `${why} You can add it to the page for programs that can show it. This program will show it as a plain box.`,
          buttons: [{ id: "add", label: "Add", kind: "primary" }, { id: "cancel", label: "Cancel" }],
        });
        if (answer !== "add") return;
      }
      applyInfo(await engine.call("insertModel", current, { bytes, format, bounds, name: file.name, poster }));
      goTo(current, [bounds[0], bounds[1]]);
    }, true);
  };

  return {
    menu: [
      { label: "Add a 3D model…", description: "Add a U3D or PRC model to this page.", isDisabled: !doc || busy, onClick: () => void add() },
      { label: "Show 3D models", description: "List the models in the document and the parts of the model shown in 3D.", isDisabled: !doc, onClick: () => showPanel(PANEL) },
    ],
    element: null,
    panels: doc
      ? [
          {
            id: PANEL,
            label: "3D models",
            render: () => <ModelsPanel engine={engine} revision={doc.revision} live={stage} onGoTo={(model) => goTo(model.page, [model.bounds[0], model.bounds[1]])} />,
          },
        ]
      : [],
    pageLayer: (index, page, { scale, turn, visible }) =>
      doc ? (
        <ModelLayer
          engine={engine}
          index={index}
          page={page}
          revision={doc.revision}
          scale={scale}
          turn={turn}
          visible={visible}
          live={live?.page === index ? live.id : null}
          dialogs={dialogs}
          change={change}
          onStart={(id) => setLive({ page: index, id })}
          onClose={close}
          onLive={onLive}
          onShowParts={() => showPanel(PANEL)}
        />
      ) : null,
  };
}
