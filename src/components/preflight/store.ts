/// The user's own preflight profiles, kept in the browser's local storage.
import { BUILT_IN, cleanProfile } from "../../engine/preflight-profiles";
import type { PreflightProfile } from "../../engine/preflight-types";

const KEY = "pdfed.preflight.profiles";

export function loadProfiles(): PreflightProfile[] {
  try {
    const held: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(held)
      ? held.flatMap((item) => {
          try {
            return [cleanProfile(item)];
          } catch {
            return [];
          }
        })
      : [];
  } catch {
    return [];
  }
}

export function storeProfiles(profiles: PreflightProfile[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(profiles));
  } catch {
    // Storage that is full or forbidden: the profiles last as long as the window.
  }
}

export const isBuiltIn = (name: string) => BUILT_IN.some((p) => p.name === name);

/** `name`, numbered if need be so that it is nobody else's. */
export function freeName(name: string, taken: PreflightProfile[]): string {
  const used = new Set([...BUILT_IN, ...taken].map((p) => p.name));
  if (!used.has(name)) return name;
  let n = 2;
  while (used.has(`${name} ${n}`)) n++;
  return `${name} ${n}`;
}
