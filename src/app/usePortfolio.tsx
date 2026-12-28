import type { Feature, FeatureArgs } from "./feature";

/** Portfolios: a PDF that is a collection of files. */
export function usePortfolio(_args: FeatureArgs): Feature {
  return { menu: [], element: null };
}
