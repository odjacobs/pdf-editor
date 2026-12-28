import { useEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import type { MediaClipInfo, MediaSource } from "../../engine/types";
import { hasSystemPlayer } from "../../platform/media";
import { playableType } from "./media";

export interface MediaActions {
  /** The bytes of a source that is not on the web: from the document, or from the file beside it. */
  bytes(clip: MediaClipInfo, index: number): Promise<Uint8Array>;
  /** Ask before anything is fetched from the web. */
  allow(address: string): Promise<boolean>;
  openInSystem(clip: MediaClipInfo, index: number): void;
  save(clip: MediaClipInfo, index: number): void;
  openAddress(address: string): void;
}

interface Props {
  clip: MediaClipInfo;
  actions: MediaActions;
  /** Finished, or put away. */
  onStop: () => void;
  /** Called with the element while there is one, so that the page's buttons can work it. */
  element: (el: HTMLMediaElement | null) => void;
}

type State = { kind: "loading" } | { kind: "playing"; url: string; index: number } | { kind: "failed"; why: string; index: number };

const cannotPlay = (source: MediaSource) => `The program cannot play this type of ${source.content === "video" ? "video" : "sound"} (${source.type}).`;

/** A clip playing over its place on the page, or the reason it cannot and what can be done instead. */
export function Player({ clip, actions, onStop, element }: Props) {
  const [state, setState] = useState<State>({ kind: "loading" });
  /** Sources before this one have been tried and failed. */
  const [from, setFrom] = useState(0);
  const plays = useRef(0);
  const [showControls, setShowControls] = useState(clip.options.controls);
  // The workspace hands these in afresh each time it draws; the clip is loaded once.
  const latest = useRef({ actions, onStop, element });
  latest.current = { actions, onStop, element };

  useEffect(() => {
    let stale = false;
    let made = "";
    void (async () => {
      const index = clip.sources.findIndex((s, i) => i >= from && playableType(s) !== null);
      if (index < 0) {
        const last = Math.max(0, from - 1);
        setState({ kind: "failed", why: cannotPlay(clip.sources[last]), index: last });
        return;
      }
      const source = clip.sources[index];
      try {
        let url: string;
        if (source.where === "url") {
          if (!/^https?:\/\//i.test(source.link!)) throw new Error("This address is not a web address. The program will not open it.");
          if (!(await latest.current.actions.allow(source.link!))) {
            if (!stale) latest.current.onStop();
            return;
          }
          url = source.link!;
        } else {
          const bytes = await latest.current.actions.bytes(clip, index);
          url = made = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: playableType(source)! }));
        }
        if (stale) URL.revokeObjectURL(made);
        else setState({ kind: "playing", url, index });
      } catch (err) {
        if (!stale) setState({ kind: "failed", why: err instanceof Error ? err.message : String(err), index });
      }
    })();
    return () => {
      stale = true;
      if (made) URL.revokeObjectURL(made);
    };
  }, [clip.page, clip.id, from]); // eslint-disable-line react-hooks/exhaustive-deps

  if (state.kind === "loading") return <div className="media-note" role="status">The program loads the clip…</div>;

  if (state.kind === "failed") {
    const source = clip.sources[state.index];
    return (
      <div className="media-note media-failed" role="alert">
        <span>{state.why}</span>
        <div className="media-buttons">
          {source.where === "url" ? (
            <Button size="sm" label="Open in the browser" onClick={() => actions.openAddress(source.link!)} />
          ) : source.where === "file" && !hasSystemPlayer ? null : ( // In a browser there is no file beside the document to save.
            <>
              <Button size="sm" label="Open in the system's player" onClick={() => actions.openInSystem(clip, state.index)} />
              <Button size="sm" label="Save the clip…" onClick={() => actions.save(clip, state.index)} />
            </>
          )}
          <Button size="sm" variant="ghost" label="Close" onClick={onStop} />
        </div>
      </div>
    );
  }

  const Element = clip.sources[state.index].content;
  return (
    <>
      <Element
        className={`media-element media-${Element}`}
        aria-label={clip.title || "Clip"}
        src={state.url}
        controls={showControls}
        loop={clip.options.repeat === 0}
        autoPlay={false}
        style={Element === "video" ? { objectFit: clip.options.fit } : undefined}
        ref={(el: HTMLMediaElement | null) => latest.current.element(el)}
        onLoadedData={(e) => {
          const el = e.currentTarget;
          el.volume = clip.options.volume;
          // A webview may refuse to start by itself; the controls then offer it.
          void el.play().catch(() => setShowControls(true));
        }}
        onEnded={(e) => {
          if (++plays.current < clip.options.repeat) void e.currentTarget.play();
          else onStop();
        }}
        onError={() => setFrom(state.index + 1)}
        onClick={(e: React.MouseEvent<HTMLMediaElement>) => {
          if (showControls) return;
          const el = e.currentTarget;
          if (el.paused) void el.play();
          else el.pause();
        }}
      />
      {/* With the controls hidden, this is the way to stop besides Esc. */}
      {!showControls && (
        <button type="button" className="media-stop" aria-label="Stop" title="Stop (Esc)" onClick={onStop}>
          ×
        </button>
      )}
    </>
  );
}
