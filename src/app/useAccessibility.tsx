import type { Feature, FeatureArgs } from "./feature";

/** Accessibility: tags, reading order, alternate text and the accessibility check. */
export function useAccessibility(_args: FeatureArgs): Feature {
  return { menu: [], element: null };
}
