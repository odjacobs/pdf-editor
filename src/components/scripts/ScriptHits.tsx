import { useEffect, useState } from "react";
import type { EngineClient } from "../../engine/client";
import type { PageInfo, ScriptClickable } from "../../engine/types";
import type { FieldScripting } from "./fieldScripting";
import "./scripts.css";

interface Props {
  engine: EngineClient;
  index: number;
  page: PageInfo;
  revision: number;
  visible: boolean;
  onClick: (id: number) => void;
  scripting: FieldScripting;
}

/** The push buttons, links and unfillable fields of a page that have scripts, as places to point at and click. They take clicks only while the Select tool is in use (see scripts.css). */
export function ScriptHits({ engine, index, page, revision, visible, onClick, scripting }: Props) {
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
            onClick={() => hit.triggers.includes("U") && onClick(hit.id)}
            onPointerEnter={() => hit.triggers.includes("E") && void scripting.event(index, hit.id, "E")}
            onPointerLeave={() => hit.triggers.includes("X") && void scripting.event(index, hit.id, "X")}
            onPointerDown={() => hit.triggers.includes("D") && void scripting.event(index, hit.id, "D")}
            onFocus={() => void scripting.focus(index, hit.id, hit.triggers)}
            onBlur={() => void scripting.blur(hit.id)}
          />
        );
      })}
    </>
  );
}
