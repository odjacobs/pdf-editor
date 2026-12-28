/// An engine in a worker of its own for a run: one, with none of the drawing
/// engines the open document has, since nothing of these files is shown.
import type { ActionEngine } from "./types";
import type { EngineMethod, EngineRequest, EngineResponse } from "../engine/types";

export function workerEngine(): ActionEngine {
  const worker = new Worker(new URL("../engine/engine.worker.ts", import.meta.url), { type: "module" });
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
  let next = 1;
  const fail = (message: string) => {
    for (const entry of pending.values()) entry.reject(new Error(message));
    pending.clear();
  };
  worker.onmessage = ({ data }: MessageEvent<EngineResponse>) => {
    const entry = pending.get(data.id);
    pending.delete(data.id);
    if (data.ok) entry?.resolve(data.result);
    else entry?.reject(new Error(data.error));
  };
  worker.onerror = (event) => fail(event.message || "The engine stopped.");
  return {
    call(method: EngineMethod, ...args: unknown[]) {
      const id = next++;
      return new Promise<never>((resolve, reject) => {
        pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
        worker.postMessage({ id, method, args } satisfies EngineRequest);
      });
    },
    dispose() {
      worker.terminate();
      fail("The program closed the engine.");
    },
  };
}
