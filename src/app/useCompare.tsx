import type { Feature, FeatureArgs } from "./feature";

/** Comparing two versions of a document. */
export function useCompare(_args: FeatureArgs): Feature {
  return { menu: [], element: null };
}
