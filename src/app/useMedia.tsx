import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import type { Feature, FeatureArgs } from "./feature";
import { AddMediaDialog, firstFrame, MediaOptionsDialog, MediaPanel, PageMedia, type MediaActions, type Playing } from "../components/media";
import { PlaceSignature } from "../components/sign";
import { safeClipName } from "../engine/media-formats";
import type { MediaClipInfo, MediaOptions, NewClip, PageInfo, Rect } from "../engine/types";
import { openExternal } from "../platform/desktop";
import { chooseSaveTarget, writePdf } from "../platform/files";
import { openClipInSystem, readBeside } from "../platform/media";
import "../components/media/media.css";

const AUTO_PLAY = "pdf-editor.media.autoplay";

const remembered = () => {
  try {
    return localStorage.getItem(AUTO_PLAY) === "yes";
  } catch {
    return false;
  }
};

type Shown = { kind: "add"; content: "video" | "audio" } | { kind: "options"; clip: MediaClipInfo } | null;
/** A clip chosen and waiting for its place on a page. */
interface Placing {
  clip: NewClip;
  options: MediaOptions;
  poster: Uint8Array | null;
}

/** A box in the middle of a page, of the clip's shape, for one not dragged out by hand. */
function middle(page: PageInfo, width: number, height: number): Rect {
  const scale = Math.min(1, (page.width * 0.8) / width, (page.height * 0.8) / height);
  const [w, h] = [width * scale, height * scale];
  const [x, y] = [(page.width - w) / 2, (page.height - h) / 2];
  return [x, y, x + w, y + h];
}

/** Audio and video: playing a document's clips in place, and adding new ones. */
export function useMedia({ engine, dialogs, doc, busy, run, applyInfo, current, goTo, showPanel, active }: FeatureArgs): Feature {
  const [shown, setShown] = useState<Shown>(null);
  const [placing, setPlacing] = useState<Placing | null>(null);
  const [playing, setPlaying] = useState<Playing | null>(null);
  const [autoPlay, setAutoPlay] = useState(remembered);
  /** Addresses the user has agreed to fetch from. */
  const allowed = useRef(new Set<string>());

  const stop = useCallback((clip: Playing) => setPlaying((p) => (p?.page === clip.page && p.id === clip.id ? null : p)), []);

  // The clip's number holds only until the document changes, and a tab behind makes no sound.
  useEffect(() => setPlaying(null), [doc?.revision, active]);
  useEffect(() => {
    if (!doc) {
      setShown(null);
      setPlacing(null);
    }
  }, [doc]);

  const busyWith = playing !== null || placing !== null;
  useEffect(() => {
    if (!busyWith || !active) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setPlaying(null);
      setPlacing(null);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [busyWith, active]);

  // Clips that ask to start with their page, when the user has said they may. Nothing is fetched from anywhere for it.
  useEffect(() => {
    if (!autoPlay || !active || !doc) return;
    let stale = false;
    engine
      .call("mediaClips", current, 1)
      .then((clips) => {
        const clip = clips.find((c) => c.options.autoPlay && !c.hidden && c.sources[0]?.where === "embedded");
        if (!stale && clip) setPlaying({ page: clip.page, id: clip.id });
      })
      .catch((err) => console.error("Looking for clips to play failed", err));
    return () => {
      stale = true;
    };
  }, [engine, autoPlay, active, current, doc?.revision]); // eslint-disable-line react-hooks/exhaustive-deps

  const bytesOf = async (clip: MediaClipInfo, index: number, toKeep = false) => {
    const source = clip.sources[index];
    if (source.where === "file") return readBeside(doc?.handle, source.link!);
    return (await engine.call("mediaData", clip.page, clip.id, index, toKeep)).bytes;
  };

  const save = (clip: MediaClipInfo, index = 0) =>
    void run(async () => {
      const source = clip.sources[index];
      // Where to save is asked first: a browser lets a page ask only straight after a click.
      const target = await chooseSaveTarget(safeClipName(source.name, source.type), true);
      if (!target) return;
      const bytes = await bytesOf(clip, index, true);
      await writePdf(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: source.type }), source.name, target);
    });

  const actions: MediaActions = {
    bytes: bytesOf,
    allow: async (address) => {
      if (allowed.current.has(address)) return true;
      const answer = await dialogs.choose({
        title: "Play from the web",
        message: `This clip is at ${address}. If you play it, the program gets it from there. The server will then know that you read this document.`,
        buttons: [
          { id: "play", label: "Play", kind: "primary" },
          { id: "cancel", label: "Cancel" },
        ],
      });
      if (answer !== "play") return false;
      allowed.current.add(address);
      return true;
    },
    openInSystem: (clip, index) =>
      void run(async () => {
        const source = clip.sources[index];
        await openClipInSystem(await bytesOf(clip, index, true), safeClipName(source.name, source.type), source.type);
      }),
    save,
    openAddress: (address) => void run(async () => openExternal(address)),
  };

  // ---- Adding ----------------------------------------------------------------------------

  const insert = (page: number, bounds: Rect, what: Placing) =>
    run(async () => {
      applyInfo(await engine.call("insertMedia", page, bounds, what.clip, what.options, what.poster));
      showPanel("media");
    }, true);

  const add = (clip: NewClip, options: MediaOptions, inMiddle: boolean) =>
    run(async () => {
      const content = shown?.kind === "add" ? shown.content : "video";
      setShown(null);
      const frame = content === "video" && clip.bytes ? await firstFrame(clip.bytes, clip.type ?? "video/mp4") : null;
      const what = { clip, options, poster: frame?.png ?? null };
      if (!inMiddle) return setPlacing(what);
      const page = doc?.pages[current];
      if (!page) return;
      // Video at its own shape, no wider than 320 points; sound as an icon.
      const width = content === "audio" ? 48 : Math.min(frame?.width ?? 320, 320);
      const height = content === "audio" ? 48 : frame ? (width * frame.height) / frame.width : 240;
      await insert(current, middle(page, width, height), what);
    }, true);

  // ---- Changing --------------------------------------------------------------------------

  const apply = (clip: MediaClipInfo, options: MediaOptions, poster: "keep" | "frame" | Uint8Array) =>
    run(async () => {
      setShown(null);
      let picture = poster === "keep" ? null : poster === "frame" ? null : poster;
      if (poster === "frame") {
        picture = (await firstFrame(await bytesOf(clip, 0), clip.sources[0].type))?.png ?? null;
        if (!picture) throw new Error("The program cannot get an image from this video.");
      }
      if (JSON.stringify(options) !== JSON.stringify(clip.options)) applyInfo(await engine.call("setMediaOptions", clip.page, clip.id, options));
      if (picture) applyInfo(await engine.call("setMediaPoster", clip.page, clip.id, picture));
    }, true);

  const remove = (clip: MediaClipInfo) =>
    void run(async () => {
      const answer = await dialogs.choose({
        title: "Delete clip",
        message: `Delete ${clip.title || "this clip"} from page ${clip.page + 1}?`,
        buttons: [
          { id: "delete", label: "Delete", kind: "destructive" },
          { id: "cancel", label: "Cancel" },
        ],
      });
      if (answer === "delete") applyInfo(await engine.call("deleteAnnotation", clip.page, clip.id));
    });

  const toggleAutoPlay = () => {
    const next = !autoPlay;
    setAutoPlay(next);
    if (!next) setPlaying(null);
    try {
      localStorage.setItem(AUTO_PLAY, next ? "yes" : "no");
    } catch {
      // Not remembered, then.
    }
  };

  return {
    settings: [{ group: "Video and sound", label: "Play clips automatically", description: "A clip that is set to start with its page starts when you go to the page.", value: autoPlay, onChange: (on) => on !== autoPlay && toggleAutoPlay() }],
    menu: [
      { label: "Add video…", padded: true, isDisabled: !doc || busy, onClick: () => setShown({ kind: "add", content: "video" }) },
      { label: "Add sound…", padded: true, isDisabled: !doc || busy, onClick: () => setShown({ kind: "add", content: "audio" }) },
      { label: "Show media", padded: true, isDisabled: !doc, onClick: () => showPanel("media") },
      { label: "Play clips automatically", ticked: autoPlay, onClick: toggleAutoPlay },
    ],
    element: (
      <>
        {shown?.kind === "add" && <AddMediaDialog kind={shown.content} onAdd={(clip, options, inMiddle) => void add(clip, options, inMiddle)} onClose={() => setShown(null)} />}
        {shown?.kind === "options" && <MediaOptionsDialog clip={shown.clip} onApply={(options, poster) => void apply(shown.clip, options, poster)} onClose={() => setShown(null)} />}
        {placing && active && (
          <div className="media-placing" role="status">
            Drag on a page to set the position of the clip.
            <Button size="sm" label="Cancel" onClick={() => setPlacing(null)} />
          </div>
        )}
      </>
    ),
    panels: [
      {
        id: "media",
        label: "Media",
        render: () =>
          doc ? (
            <MediaPanel
              engine={engine}
              revision={doc.revision}
              pageCount={doc.pages.length}
              onGoTo={(clip) => goTo(clip.page, [clip.bounds[0], clip.bounds[1]])}
              onPlay={(clip) => {
                goTo(clip.page, [clip.bounds[0], clip.bounds[1]]);
                setPlaying({ page: clip.page, id: clip.id });
              }}
              onSave={(clip) => save(clip)}
              onOptions={(clip) => setShown({ kind: "options", clip })}
              onDelete={remove}
            />
          ) : null,
      },
    ],
    pageLayer: doc
      ? (index, page, { turn, visible }) => (
          <>
            <PageMedia engine={engine} index={index} page={page} revision={doc.revision} visible={visible} playing={playing} onPlay={setPlaying} onStop={stop} actions={actions} />
            {placing && visible && (
              <div className="media-place">
                <PlaceSignature
                  page={page}
                  turn={turn}
                  onPlace={(bounds) => {
                    const what = placing;
                    setPlacing(null);
                    void insert(index, bounds, what);
                  }}
                />
              </div>
            )}
          </>
        )
      : undefined,
  };
}
