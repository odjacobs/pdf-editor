/// What the parts of the media feature share: which clips the webview can try,
/// the words for them, and a picture taken from a video for its poster.
import type { MediaClipInfo, MediaSource } from "../../engine/types";

/** A clip on show in place. */
export interface Playing {
  page: number;
  id: number;
}

export const isClip = (playing: Playing | null, clip: { page: number; id: number }) => playing?.page === clip.page && playing.id === clip.id;

/** Types a webview may say nothing about and yet play, being close to one it knows. */
const WORTH_TRYING: Record<string, string> = { "video/quicktime": "video/mp4", "video/x-m4v": "video/mp4", "video/x-matroska": "video/webm" };

/** The type to hand the media element for a source, or null when it says it cannot play it. */
export function playableType(source: MediaSource): string | null {
  const element = document.createElement(source.content);
  if (element.canPlayType(source.type)) return source.type;
  return WORTH_TRYING[source.type] ?? null;
}

export const playable = (clip: MediaClipInfo) => clip.sources.length > 0;

export const KIND_WORDS: Record<MediaClipInfo["content"], string> = { video: "Video", audio: "Sound", flash: "Flash", "3d": "3D model", unknown: "Unknown" };

export const FLASH_NOTE = "Flash content. The file keeps it, but the program cannot play it.";

/** A frame from near the start of a video, as a PNG, with the video's size; null when the webview cannot read it. */
export function firstFrame(bytes: Uint8Array, type: string): Promise<{ png: Uint8Array; width: number; height: number } | null> {
  const source = { type, content: "video" } as MediaSource;
  const as = playableType(source);
  if (!as) return Promise.resolve(null);
  return new Promise((resolve) => {
    const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: as }));
    const video = document.createElement("video");
    let done = false;
    const finish = (result: { png: Uint8Array; width: number; height: number } | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(url);
      resolve(result);
    };
    const timer = setTimeout(() => finish(null), 8000);
    const draw = () => {
      const [width, height] = [video.videoWidth, video.videoHeight];
      if (!width || !height) return finish(null);
      const canvas = document.createElement("canvas");
      [canvas.width, canvas.height] = [width, height];
      canvas.getContext("2d")!.drawImage(video, 0, 0);
      canvas.toBlob((blob) => {
        if (!blob) return finish(null);
        void blob.arrayBuffer().then((buffer) => finish({ png: new Uint8Array(buffer), width, height }));
      }, "image/png");
    };
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.onerror = () => finish(null);
    video.onloadeddata = () => {
      // A little way in, past a black first frame. A recording with no stated length cannot be sought.
      const at = Math.min(0.1, (Number.isFinite(video.duration) ? video.duration : 0) / 2);
      if (at > 0) {
        video.onseeked = draw;
        video.currentTime = at;
      } else draw();
    };
    video.src = url;
  });
}
