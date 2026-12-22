import { useEffect, useState } from "react";
import type { EngineClient } from "../engine/client";
import type { PageInfo, PageLink } from "../engine/types";

interface Props {
  engine: EngineClient;
  index: number;
  page: PageInfo;
  revision: number;
  /** Whether the page is on or near the screen. */
  visible: boolean;
  onFollow: (link: PageLink) => void;
}

/** The links on a page, as places to click. Shown over the page while the Select tool is in use. */
export function LinkLayer({ engine, index, page, revision, visible, onFollow }: Props) {
  const [links, setLinks] = useState<PageLink[]>([]);

  useEffect(() => {
    if (!visible) return;
    let stale = false;
    engine
      .call("links", index)
      .then((found) => !stale && setLinks(found))
      .catch((err) => console.error(`Reading the links on page ${index + 1} failed`, err));
    return () => {
      stale = true;
    };
  }, [engine, index, revision, visible]);

  if (!visible) return null;
  return (
    <>
      {links.map((link, i) => {
        const [left, top, right, bottom] = link.bounds;
        const dead = link.page === null && !link.uri;
        if (dead) return null;
        const where = link.uri ?? `Page ${link.page! + 1}`;
        return (
          <button
            key={i}
            type="button"
            className="page-link"
            title={where}
            aria-label={link.uri ? `Link to ${link.uri}` : `Go to page ${link.page! + 1}`}
            style={{
              left: `${(left / page.width) * 100}%`,
              top: `${(top / page.height) * 100}%`,
              width: `${((right - left) / page.width) * 100}%`,
              height: `${((bottom - top) / page.height) * 100}%`,
            }}
            onClick={() => onFollow(link)}
          />
        );
      })}
    </>
  );
}
