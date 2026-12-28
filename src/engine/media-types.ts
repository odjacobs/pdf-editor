/// Types for audio and video: the clips a document carries or points to, playing them and adding new ones. Lengths are in points; page geometry is in page space
/// (origin at the page's top-left, y down), as in types.ts.
import type { DocInfo, Rect } from "./types";

/** The kind of annotation a clip hangs on. "SoundAction" is a link or button that plays a sound. */
export type MediaAnnotation = "Screen" | "RichMedia" | "Movie" | "Sound" | "SoundAction";

/** What there is to play. "flash" is kept but never played; "3d" belongs to the 3D feature. */
export type MediaContent = "video" | "audio" | "flash" | "3d" | "unknown";

/** One place a clip's bytes can come from. A clip may offer several, best first. */
export interface MediaSource {
  /** The file's name, safe to save under. */
  name: string;
  /** MIME type, such as video/mp4. */
  type: string;
  content: "video" | "audio";
  /** In bytes, roughly for a compressed one; null when it is not in the document. */
  size: number | null;
  /** Null when the document carries the clip; otherwise the address or the file name it points to. */
  link: string | null;
  /** How it is reached: inside the document, at a web address, or in a file named beside the document. */
  where: "embedded" | "url" | "file";
}

export interface MediaOptions {
  /** 0 to 1. */
  volume: number;
  /** How many times it plays through; 0 is over and over. */
  repeat: number;
  /** Whether the player's controls show. */
  controls: boolean;
  /** Start when the page opens. */
  autoPlay: boolean;
  /** How the picture fills the annotation's box. */
  fit: "contain" | "cover" | "fill";
}

export type MediaOperation = "play" | "stop" | "pause" | "resume";

export interface MediaClipInfo {
  /** The annotation's object number (negative, from its place in the page's list, for one written inline). Holds until a save. */
  id: number;
  page: number;
  annotation: MediaAnnotation;
  content: MediaContent;
  bounds: Rect;
  title: string;
  /** Empty for Flash and 3D, and for a media annotation that holds nothing this app can read. */
  sources: MediaSource[];
  options: MediaOptions;
  /** Its options and poster can be changed: a Screen annotation with a media rendition. */
  editable: boolean;
  /** The annotation is not shown on the page. */
  hidden: boolean;
  /** Other places on the page that work this clip: buttons to stop it, pause it and so on. */
  controls: { bounds: Rect; op: MediaOperation }[];
}

/** A clip to put into the document: a file's bytes, or a web address to link to. */
export interface NewClip {
  name: string;
  bytes?: Uint8Array;
  url?: string;
  /** MIME type; worked out from the name when left out. */
  type?: string;
}

export interface MediaData {
  name: string;
  type: string;
  bytes: Uint8Array;
}

/** What the engine does for audio and video: the clips a document carries or points to, playing them and adding new ones. */
export interface MediaApi {
  /** The clips on `count` pages from page `from`. */
  mediaClips(from: number, count: number): MediaClipInfo[];
  /**
   * An embedded clip's bytes. A sound object comes as a WAV file. `toKeep`
   * says the bytes are to leave the app (saved, or handed to another
   * program), which a document that forbids copying does not allow; playing
   * a clip in place is reading the document, and is always allowed.
   */
  mediaData(page: number, id: number, source: number, toKeep?: boolean): MediaData;
  /** Put a clip on a page as a Screen annotation. `poster` is a PNG or JPEG shown until it plays. */
  insertMedia(page: number, bounds: Rect, clip: NewClip, options: MediaOptions, poster?: Uint8Array | null): DocInfo;
  setMediaOptions(page: number, id: number, options: MediaOptions): DocInfo;
  /** Another picture for the clip; null draws a plain one. */
  setMediaPoster(page: number, id: number, poster: Uint8Array | null): DocInfo;
}
