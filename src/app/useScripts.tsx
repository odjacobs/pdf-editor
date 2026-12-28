import type { Feature, FeatureArgs } from "./feature";

/** Document JavaScript: seeing, editing and running a document's scripts. */
export function useScripts(_args: FeatureArgs): Feature {
  return { menu: [], element: null };
}
