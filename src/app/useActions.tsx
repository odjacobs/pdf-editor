import type { Feature, FeatureArgs } from "./feature";

/** Batch actions: a list of steps run on one document or many. */
export function useActions(_args: FeatureArgs): Feature {
  return { menu: [], element: null };
}
