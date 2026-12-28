import type { Feature, FeatureArgs } from "./feature";

/** Preflight: checking against print-production profiles, and fixing. */
export function usePreflight(_args: FeatureArgs): Feature {
  return { menu: [], element: null };
}
