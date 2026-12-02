import type {
  EngineApi,
  EngineMethod,
  EngineRequest,
  EngineResponse,
  RenderResult,
} from "./types";

type Pending = { resolve: (value: unknown) => void; reject: (reason: Error) => void };

interface RenderJob {
  index: number;
  scale: number;
  signal: AbortSignal;
  resolve: (result: RenderResult | null) => void;
  reject: (reason: Error) => void;
}

/** Main-thread handle to the engine worker. */
export class EngineClient {
  private worker = new Worker(new URL("./engine.worker.ts", import.meta.url), { type: "module" });
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private renderQueue: RenderJob[] = [];
  private rendering = false;

  constructor() {
    this.worker.onmessage = (event: MessageEvent<EngineResponse>) => {
      const msg = event.data;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error));
    };
  }

  call<K extends EngineMethod>(
    method: K,
    ...args: Parameters<EngineApi[K]>
  ): Promise<ReturnType<EngineApi[K]>> {
    const id = this.nextId++;
    const request: EngineRequest = { id, method, args };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.worker.postMessage(request);
    });
  }

  /**
   * Render a page, resolving to null if `signal` aborts first. Renders are
   * sent to the worker one at a time, newest request first, so that pages
   * scrolled past (and aborted) never cost a render.
   */
  render(index: number, scale: number, signal: AbortSignal): Promise<RenderResult | null> {
    return new Promise((resolve, reject) => {
      this.renderQueue.push({ index, scale, signal, resolve, reject });
      void this.pumpRenders();
    });
  }

  private async pumpRenders() {
    if (this.rendering) return;
    this.rendering = true;
    try {
      for (let job = this.renderQueue.pop(); job; job = this.renderQueue.pop()) {
        if (job.signal.aborted) {
          job.resolve(null);
          continue;
        }
        try {
          const result = await this.call("renderPage", job.index, job.scale);
          job.resolve(job.signal.aborted ? null : result);
        } catch (err) {
          job.reject(err as Error);
        }
      }
    } finally {
      this.rendering = false;
    }
  }
}
