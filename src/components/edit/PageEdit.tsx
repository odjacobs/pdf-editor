import { useEffect, useState } from "react";
import type { EngineClient } from "../../engine/client";
import type { EditableLink, PageInfo, PageObject } from "../../engine/types";
import { LinkEditLayer, type LinkEditLayerProps } from "./LinkEditLayer";
import { ObjectLayer, type ObjectLayerProps } from "./ObjectLayer";

interface Common {
  engine: EngineClient;
  index: number;
  page: PageInfo;
  /** Changes whenever the document does: the page is then read again. */
  revision: number;
  /** Whether the page is on or near the screen. */
  visible: boolean;
}

/** What the engine lists for a page, read again when the document changes. Kept while the next list loads, so nothing flickers. */
function useListed<T>(engine: EngineClient, read: (engine: EngineClient) => Promise<T[]>, what: string, { index, revision, visible }: Common): T[] {
  const [listed, setListed] = useState<T[]>([]);
  useEffect(() => {
    if (!visible) return;
    let stale = false;
    read(engine)
      .then((found) => !stale && setListed(found))
      .catch((err) => console.error(`Reading the ${what} on page ${index + 1} failed`, err));
    return () => {
      stale = true;
    };
    // `read` is made anew on every render; what it reads depends only on these.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, index, revision, visible]);
  return listed;
}

/** A page's pictures and drawings, to pick up and change. */
export function PageObjects(props: Common & Omit<ObjectLayerProps, "objects">) {
  const { engine, index, revision: _revision, visible, ...layer } = props;
  const objects = useListed<PageObject>(engine, (e) => e.call("pageObjects", index), "pictures and drawings", props);
  return visible ? <ObjectLayer {...layer} objects={objects} /> : null;
}

/** A page's links, to draw, move and change. */
export function PageLinks(props: Common & Omit<LinkEditLayerProps, "links">) {
  const { engine, index, revision: _revision, visible, ...layer } = props;
  const links = useListed<EditableLink>(engine, (e) => e.call("editableLinks", index), "links", props);
  return visible ? <LinkEditLayer {...layer} links={links} /> : null;
}
