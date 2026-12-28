import type { Feature, FeatureArgs } from "./feature";

/** Audio and video: playing a document's clips in place, and adding new ones. */
export function useMedia(_args: FeatureArgs): Feature {
  return { menu: [], element: null };
}
