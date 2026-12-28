import { Fragment, useEffect, useRef, useState } from "react";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Lock } from "lucide-react";
import type { EngineClient } from "../../engine/client";
import { messageOf, useLoaded } from "./useLoaded";
import "./panels.css";

interface Props {
  engine: EngineClient;
  /** Changes whenever the document does: the layers are then read again. */
  revision: number;
  /** A layer was shown or hidden: the pages need drawing again. */
  onChanged: () => void;
}

/** The document's layers, each with a box to show or hide it. */
export function LayersPanel({ engine, revision, onChanged }: Props) {
  const { data, error, setData } = useLoaded(engine, (e) => e.call("layers"), revision);
  /** The layer being switched, and why the last switch failed. */
  const [busy, setBusy] = useState<number | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const latest = useRef(revision);
  latest.current = revision;
  useEffect(() => setFailure(null), [engine, revision]);

  const toggle = async (id: number, visible: boolean) => {
    if (busy !== null) return;
    const asked = revision;
    setBusy(id);
    setFailure(null);
    try {
      const layers = await engine.call("setLayerVisible", id, visible);
      // If the document changed meanwhile, the reload that follows has the newer list.
      if (latest.current === asked) setData(layers);
      onChanged();
    } catch (err) {
      if (latest.current === asked) setFailure(messageOf(err));
    } finally {
      setBusy(null);
    }
  };

  if (error) {
    return (
      <p className="panel-note panel-error" role="alert">
        The program cannot read the layers: {error}
      </p>
    );
  }
  if (!data) return <p className="panel-note" role="status">The program reads the layers…</p>;
  if (!data.length) return <p className="panel-note">This document has no layers.</p>;

  return (
    <div className="panel-scroll">
      {failure && (
        <p className="panel-note panel-error" role="alert">
          The program cannot change the layer: {failure}
        </p>
      )}
      <div className="panel-layers" role="group" aria-label="Layers">
        {data.map((layer, i) => (
          <Fragment key={layer.id}>
            {layer.group !== null && layer.group !== data[i - 1]?.group && (
              <h3 className="panel-heading">{layer.group}</h3>
            )}
            <div className="panel-layer" style={{ paddingLeft: Math.min(layer.depth, 8) * 16 }}>
              <CheckboxInput
                size="sm"
                label={layer.name}
                value={layer.visible}
                isLoading={busy === layer.id}
                isDisabled={layer.locked}
                disabledMessage={layer.locked ? "The document locks this layer" : undefined}
                labelIcon={layer.locked ? <Lock size={12} aria-hidden="true" /> : undefined}
                onChange={(visible) => void toggle(layer.id, visible)}
              />
            </div>
          </Fragment>
        ))}
      </div>
    </div>
  );
}
