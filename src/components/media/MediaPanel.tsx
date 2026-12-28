import { useEffect, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import type { EngineClient } from "../../engine/client";
import type { MediaClipInfo } from "../../engine/types";
import { formatSize } from "../panels/format";
import { FLASH_NOTE, KIND_WORDS, playable } from "./media";
import "../panels/panels.css";
import "./media.css";

interface Props {
  engine: EngineClient;
  revision: number;
  pageCount: number;
  onGoTo: (clip: MediaClipInfo) => void;
  onPlay: (clip: MediaClipInfo) => void;
  onSave: (clip: MediaClipInfo) => void;
  onOptions: (clip: MediaClipInfo) => void;
  onDelete: (clip: MediaClipInfo) => void;
}

const ANNOTATION_WORDS: Record<MediaClipInfo["annotation"], string> = { Screen: "Screen", RichMedia: "Rich media", Movie: "Movie", Sound: "Sound comment", SoundAction: "Sound on a link" };
/** Pages read at a time, so that a long document does not hold up everything else. */
const AT_ONCE = 100;

function whereWords(clip: MediaClipInfo): string {
  const source = clip.sources[0];
  if (!source) return "";
  if (source.where === "embedded") return source.size === null ? "Embedded" : `Embedded, ${formatSize(source.size)}`;
  return `Linked: ${source.link}`;
}

/** Every clip in the document. */
export function MediaPanel({ engine, revision, pageCount, onGoTo, onPlay, onSave, onOptions, onDelete }: Props) {
  const [clips, setClips] = useState<MediaClipInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let stale = false;
    void (async () => {
      try {
        const found: MediaClipInfo[] = [];
        for (let from = 0; from < pageCount && !stale; from += AT_ONCE) found.push(...(await engine.call("mediaClips", from, AT_ONCE)));
        if (!stale) setClips(found);
      } catch (err) {
        if (!stale) setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      stale = true;
    };
  }, [engine, revision, pageCount]);

  if (error) return <p className="panel-note panel-error" role="alert">The program cannot read the clips: {error}</p>;
  if (!clips) return <p className="panel-note" role="status">The program reads the clips…</p>;
  if (!clips.length) return <p className="panel-note">This document has no video or sound.</p>;

  return (
    <div className="panel-scroll">
      <ul className="media-list" aria-label="Video and sound">
        {clips.map((clip) => {
          const name = clip.title || KIND_WORDS[clip.content];
          return (
            <li key={`${clip.page}:${clip.id}`}>
              <span className="panel-title" title={name}>{name}</span>
              <span className="media-detail">
                Page {clip.page + 1} · {KIND_WORDS[clip.content]} · {ANNOTATION_WORDS[clip.annotation]}
                {clip.sources[0] && ` · ${clip.sources[0].type}`}
              </span>
              <span className="media-detail" title={whereWords(clip)}>{clip.content === "flash" ? FLASH_NOTE : whereWords(clip)}</span>
              <div className="media-buttons">
                <Button size="sm" label="Go to" aria-label={`Go to ${name}`} onClick={() => onGoTo(clip)} />
                {playable(clip) && <Button size="sm" label="Play" aria-label={`Play ${name} from the list`} onClick={() => onPlay(clip)} />}
                {clip.sources[0] && clip.sources[0].where !== "url" && <Button size="sm" label="Save…" aria-label={`Save ${name}`} onClick={() => onSave(clip)} />}
                {clip.editable && <Button size="sm" label="Options…" aria-label={`Options for ${name}`} onClick={() => onOptions(clip)} />}
                {clip.annotation !== "SoundAction" && clip.id > 0 && <Button size="sm" label="Delete" aria-label={`Delete ${name}`} onClick={() => onDelete(clip)} />}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
