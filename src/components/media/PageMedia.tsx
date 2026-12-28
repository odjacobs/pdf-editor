import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Play } from "lucide-react";
import type { EngineClient } from "../../engine/client";
import type { MediaClipInfo, MediaOperation, PageInfo, Rect } from "../../engine/types";
import { FLASH_NOTE, isClip, playable, type Playing } from "./media";
import { Player, type MediaActions } from "./Player";
import "./media.css";

interface Props {
  engine: EngineClient;
  index: number;
  page: PageInfo;
  revision: number;
  visible: boolean;
  playing: Playing | null;
  onPlay: (clip: Playing) => void;
  onStop: (clip: Playing) => void;
  actions: MediaActions;
}

const WORDS: Record<MediaOperation, string> = { play: "Play clip", stop: "Stop clip", pause: "Pause clip", resume: "Continue clip" };

/** What lies over a page's clips: a button to play each, and the player of the one playing. */
export function PageMedia({ engine, index, page, revision, visible, playing, onPlay, onStop, actions }: Props) {
  const [clips, setClips] = useState<MediaClipInfo[]>([]);
  const elements = useRef(new Map<number, HTMLMediaElement>());

  useEffect(() => {
    if (!visible) return;
    let stale = false;
    engine
      .call("mediaClips", index, 1)
      .then((found) => !stale && setClips(found))
      .catch((err) => console.error(`Reading the clips on page ${index + 1} failed`, err));
    return () => {
      stale = true;
    };
  }, [engine, index, revision, visible]);

  // A clip stops when its page is scrolled far away, or the page is taken down.
  const here = playing?.page === index ? playing : null;
  const shown = useRef<Playing | null>(null);
  const stop = useRef(onStop);
  stop.current = onStop;
  useEffect(() => {
    if (here && visible) shown.current = here;
    else if (here && shown.current?.id === here.id) stop.current(here);
    if (!here) shown.current = null;
  }, [here, visible]);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const was = shown.current;
      // Asked a moment later: React also takes effects down only to put them straight back.
      queueMicrotask(() => !mounted.current && was && stop.current(was));
    };
  }, []);

  if (!visible) return null;
  const place = ([x0, y0, x1, y1]: Rect): CSSProperties => ({
    left: `${(x0 / page.width) * 100}%`,
    top: `${(y0 / page.height) * 100}%`,
    width: `${((x1 - x0) / page.width) * 100}%`,
    height: `${((y1 - y0) / page.height) * 100}%`,
  });
  const work = (id: number, op: MediaOperation) => {
    const el = elements.current.get(id);
    if (op === "stop") onStop({ page: index, id });
    else if (op === "pause") el?.pause();
    else if (el) void el.play();
    else onPlay({ page: index, id });
  };

  return (
    <>
      {clips
        .filter((clip) => !clip.hidden && clip.content !== "3d")
        .map((clip) => {
          const on = isClip(playing, clip);
          return (
            <div key={clip.id}>
              {clip.content === "flash" ? (
                <div className="media-box media-flash" style={place(clip.bounds)}>
                  <span className="media-note">{FLASH_NOTE}</span>
                </div>
              ) : (
                playable(clip) && (
                  // Only the button and the player take the pointer, so the annotation can still be selected and moved.
                  <div className={on ? "media-box media-on" : "media-box"} style={place(clip.bounds)}>
                    {on ? (
                      <Player
                        clip={clip}
                        actions={actions}
                        onStop={() => onStop({ page: index, id: clip.id })}
                        element={(el) => (el ? elements.current.set(clip.id, el) : elements.current.delete(clip.id))}
                      />
                    ) : (
                      <button type="button" className="media-play" aria-label={`Play ${clip.title || "clip"}`} title={clip.title || "Play"} onClick={() => onPlay({ page: index, id: clip.id })}>
                        <Play aria-hidden />
                      </button>
                    )}
                  </div>
                )
              )}
              {playable(clip) &&
                clip.controls.map((control, i) => (
                  <button key={i} type="button" className="page-link" style={place(control.bounds)} aria-label={WORDS[control.op]} title={WORDS[control.op]} onClick={() => work(clip.id, control.op)} />
                ))}
            </div>
          );
        })}
    </>
  );
}
