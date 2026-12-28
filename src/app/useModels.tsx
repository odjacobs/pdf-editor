import type { Feature, FeatureArgs } from "./feature";

/** 3D models: viewing a document's U3D and PRC models, and adding new ones. */
export function useModels(_args: FeatureArgs): Feature {
  return { menu: [], element: null };
}
