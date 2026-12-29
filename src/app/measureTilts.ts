/// Measuring the tilt of each page, one page at a time, so that the user sees
/// the progress and can stop. The document does not change.
import type { Tilt } from "../engine/deskew";
import type { EngineClient } from "../engine/client";

/** The tilt of each of these pages, or null for one with no clear angle. Stops with an AbortError when `signal` aborts. */
export async function measureTilts(engine: EngineClient, pages: number[], progress: (done: number) => void, signal: AbortSignal): Promise<(Tilt | null)[]> {
  const tilts: (Tilt | null)[] = [];
  for (const page of pages) {
    signal.throwIfAborted();
    tilts.push(await engine.call("measureTilt", page));
    progress(tilts.length);
  }
  signal.throwIfAborted();
  return tilts;
}
