import { useEffect, useState } from "react";
import type { EngineClient } from "../../engine/client";
import type { FormField, PageInfo } from "../../engine/types";
import { FieldLayer, type FieldLayerProps } from "./FieldLayer";

interface Props extends Omit<FieldLayerProps, "fields"> {
  engine: EngineClient;
  index: number;
  page: PageInfo;
  /** Changes whenever the document does: the fields are then read again. */
  revision: number;
  /** Whether the page is on or near the screen. */
  visible: boolean;
}

/** A page's form fields, to arrange and add to. The list is kept while the next one loads, so nothing flickers. */
export function PageFields({ engine, index, revision, visible, ...layer }: Props) {
  const [fields, setFields] = useState<FormField[]>([]);
  useEffect(() => {
    if (!visible) return;
    let stale = false;
    engine
      .call("formFields", index)
      .then((found) => !stale && setFields(found))
      .catch((err) => console.error(`Reading the form fields on page ${index + 1} failed`, err));
    return () => {
      stale = true;
    };
  }, [engine, index, revision, visible]);
  return visible ? <FieldLayer {...layer} fields={fields} /> : null;
}
