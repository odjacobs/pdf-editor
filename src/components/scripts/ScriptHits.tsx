import { useEffect, useState } from "react";
import type { EngineClient } from "../../engine/client";
import type { PageInfo, ScriptClickable } from "../../engine/types";
import "./scripts.css";

interface Props {
  engine: EngineClient;
  index: number;
  page: PageInfo;
  revision: number;
  visible: boolean;
  onClick: (id: number) => void;
}

/** The push buttons and links of a page that run a script, as places to click. They take clicks only while the Select tool is in use (see scripts.css). */
export function ScriptHits({ engine, index, page, revision, visible, onClick }: Props) {
  const [hits, setHits] = useState<ScriptClickable[]>([]);
  useEffect(() => {
    if (!visible) return;
    let stale = false;
    engine
      .call("scriptClickables", index)
      .then((found) => !stale && setHits(found))
      .catch((err) => console.error(`Reading the scripts on page ${index + 1} failed`, err));
    return () => {
      stale = true;
    };
  }, [engine, index, revision, visible]);

  if (!visible) return null;
  return (
    <>
      {hits.map((hit) => {
        const [left, top, right, bottom] = hit.bounds;
        return (
          <button
            key={hit.id}
            type="button"
            className="script-hit"
            aria-label={hit.label}
            title={hit.label}
            style={{
              left: `${(left / page.width) * 100}%`,
              top: `${(top / page.height) * 100}%`,
              width: `${((right - left) / page.width) * 100}%`,
              height: `${((bottom - top) / page.height) * 100}%`,
            }}
            onClick={() => onClick(hit.id)}
          />
        );
      })}
    </>
  );
}
