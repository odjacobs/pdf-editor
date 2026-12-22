import { useEffect, useState } from "react";
import type { EngineClient } from "../../engine/client";

/** What a panel has from the engine: still loading, the answer, or why there is none. */
export interface Loaded<T> {
  data: T | null;
  error: string | null;
  /** Replace the answer, for a panel whose change returns the new one. */
  setData: (data: T) => void;
}

export const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Ask the engine for something, and again whenever `revision` changes. The
 * last answer stays on show while the next is on its way, and an answer to an
 * out-of-date question is ignored.
 */
export function useLoaded<T>(engine: EngineClient, ask: (engine: EngineClient) => Promise<T>, revision: number): Loaded<T> {
  const [state, setState] = useState<{ data: T | null; error: string | null }>({ data: null, error: null });

  useEffect(() => {
    let stale = false;
    ask(engine).then(
      (data) => !stale && setState({ data, error: null }),
      (error: unknown) => !stale && setState({ data: null, error: messageOf(error) }),
    );
    return () => {
      stale = true;
    };
  }, [engine, revision]); // eslint-disable-line react-hooks/exhaustive-deps

  return { ...state, setData: (data) => setState({ data, error: null }) };
}
